/**
 * Short links and PDFs for school documents. A receipt or fee structure is rendered to a PDF with the same headless-Chromium stack
 * the PMS documents use, the first time its link is opened, then kept in Storage. Links look like pay.samuhia.co.ke/s/<code>;
 * receipts also verify at pay.samuhia.co.ke/v/<receiptNo>.<verifyCode> (this is what the receipt's QR code opens).
 * A fee structure shows the whole year, so its stored PDF is keyed by content and renews when any published term changes.
 */
import * as crypto from "crypto";
import * as admin from "firebase-admin";
import QRCode from "qrcode";
import { onRequest } from "firebase-functions/v2/https";
import { BUNDLE_SECRETS } from "../secretsBundle";
import { deskDb } from "../desk/db";
import { htmlToPdfOnce } from "../compliance/pdf";
import { FEE_COL, feeDb } from "./db";
import { ALPHABET } from "./payCode";
import { Brand, WHATSAPP_NUMBER, makeBrand, okLogo, receiptHtml, structureHtml, verifyHtml } from "./render";
import { verifyReceipt } from "./service";
import { decorateSchoolDoc } from "../signing/school";
import { StructureData, structuresForClass } from "./structures";

export const LINKS_COL = "schoolDocLinks";
export const PUBLIC_BASE = "https://pay.samuhia.co.ke";
export const docUrl = (code: string): string => `${PUBLIC_BASE}/s/${code}`;
const lower = ALPHABET.toLowerCase();

export type DocLink =
  | { kind: "receipt"; schoolId: string; receiptNo: string }
  | { kind: "structure"; schoolId: string; termKey: string; classCode: string; items: { name: string; amountMinor: number }[]; dueAt: number };

export async function createDocLink(link: DocLink, now = Date.now()): Promise<string> {
  for (let i = 0; i < 8; i++) {
    const code = Array.from({ length: 8 }, () => lower[crypto.randomInt(lower.length)]).join("");
    try { await deskDb().collection(LINKS_COL).doc(code).create({ ...link, createdAt: now, clicks: 0 }); return code; }
    catch (e) { if ((e as { code?: unknown }).code !== 6 && !/ALREADY_EXISTS/.test(String((e as Error).message))) throw e; }
  }
  throw new Error("Could not create a document link");
}

export async function brandFor(schoolId: string): Promise<Brand> {
  const db = feeDb();
  const [school, brand, logo] = await Promise.all([db.doc(`${FEE_COL.schools}/${schoolId}`).get(), db.doc(`schoolBranding/${schoolId}`).get(), db.doc(`schoolLogos/${schoolId}`).get()]);
  const l = logo.data() as { mime?: string; b64?: string } | undefined;
  const uri = l?.mime && l.b64 ? `data:${l.mime};base64,${l.b64}` : undefined;
  const sd = school.data() as { name?: string; phone?: string; email?: string; address?: string } | undefined;
  const raw = { phone: sd?.phone, email: sd?.email, address: sd?.address, ...(brand.data() as Record<string, unknown> | undefined) };
  return makeBrand(sd?.name ?? "School", raw, okLogo(uri) ? uri : undefined);
}

async function qr(url: string): Promise<string> { return QRCode.toString(url, { type: "svg", margin: 0, errorCorrectionLevel: "M" }); }

export async function renderLinkHtml(link: DocLink): Promise<string | null> {
  const db = feeDb();
  const brand = await brandFor(link.schoolId);
  if (link.kind === "receipt") {
    const r = (await db.doc(`${FEE_COL.receipts}/${link.receiptNo}`).get()).data() as (Parameters<typeof receiptHtml>[1] & { schoolId?: string }) | undefined;
    if (!r || r.schoolId !== link.schoolId) return null;
    return receiptHtml(brand, r, await qr(`${PUBLIC_BASE}/v/${r.receiptNo}.${r.verifyCode}`));
  }
  const settings = (await db.doc(`${FEE_COL.settings}/${link.schoolId}`).get()).data() as { payCode?: string; parentSharePct?: number } | undefined;
  const wa = ((await db.doc(`${FEE_COL.config}/fees`).get()).data() as { whatsappNumber?: string } | undefined)?.whatsappNumber;
  const [year, t] = link.termKey.split("_");
  const whatsapp = typeof wa === "string" && wa ? wa.slice(0, 20) : WHATSAPP_NUMBER;
  // The other terms of the same year: published ones only, so a school's drafts never reach parents.
  const others = (await structuresForClass(link.schoolId, link.classCode, undefined, true))
    .map((d) => d.data() as StructureData)
    .filter((x) => x.termKey !== link.termKey && x.termKey.startsWith(`${year}_`))
    .map((x) => ({ term: Number(x.termKey.slice(-1)), items: x.items, dueAt: x.dueAt }));
  const digits = whatsapp.replace(/\D/g, "").replace(/^0/, "254");
  return decorateSchoolDoc(structureHtml(brand, {
    termLabel: `${t.replace("T", "Term ")} ${year}`, termNo: Number(t.slice(1)), year, others, classCode: link.classCode, items: link.items, dueAt: link.dueAt,
    payCode: settings?.payCode, whatsapp, parentPaysCost: (settings?.parentSharePct ?? 0) > 0,
    qrSvg: settings?.payCode ? await qr(`https://wa.me/${digits}`) : undefined,
  }), link.schoolId);
}

export async function getPdf(code: string): Promise<Buffer | null> {
  const bucket = admin.storage().bucket();
  const link = (await deskDb().collection(LINKS_COL).doc(code).get()).data() as (DocLink & { createdAt?: number }) | undefined;
  if (!link) return null;
  // A receipt never changes, so it is served straight from Storage. A structure is checked against today's published terms.
  let file = bucket.file(`schoolfees/${code}.pdf`);
  if (link.kind === "receipt" && (await file.exists())[0]) return (await file.download())[0];
  const html = await renderLinkHtml(link);
  if (!html) return null;
  if (link.kind === "structure") {
    file = bucket.file(`schoolfees/${code}-${crypto.createHash("sha256").update(html).digest("hex").slice(0, 16)}.pdf`);
    if ((await file.exists())[0]) return (await file.download())[0];
  }
  const pdf = await htmlToPdfOnce(html, "Shule Yangu by MyRegister · a Samuhia product", "Page");
  await file.save(pdf, { contentType: "application/pdf", resumable: false }).catch((e) => console.error("pdf cache", (e as Error).message));
  return pdf;
}

/** pay.samuhia.co.ke/s/<code> (PDF) and /v/<receiptNo>.<verifyCode> (receipt check page). Hosting rewrites both paths here. */
export const schoolDocLink = onRequest({ region: "us-central1", memory: "1GiB", maxInstances: 5, timeoutSeconds: 120, secrets: BUNDLE_SECRETS }, async (req, res) => {
  res.set({ "Cache-Control": "private, max-age=300", "X-Robots-Tag": "noindex", "X-Content-Type-Options": "nosniff" });
  const path = req.path || "";
  try {
    const v = /^\/v\/(SYR-\d{4}-[A-Z0-9]{6})\.([A-Z0-9]{8})\/?$/i.exec(path);
    if (v) {
      const out = await verifyReceipt({ receiptNo: v[1], verifyCode: v[2] });
      let brand: Brand | null = null;
      if (out.ok && out.valid) {
        const r = (await feeDb().doc(`${FEE_COL.receipts}/${v[1].toUpperCase()}`).get()).data() as { schoolId?: string } | undefined;
        if (r?.schoolId) brand = await brandFor(r.schoolId);
      }
      res.status(out.ok && out.valid ? 200 : 404).type("html").send(verifyHtml(brand, out.ok ? out : { valid: false }));
      return;
    }
    const m = /^\/s\/([a-z0-9]{8})\/?$/.exec(path);
    if (!m) { res.status(404).send("Not found"); return; }
    const pdf = await getPdf(m[1]);
    if (!pdf) { res.status(404).send("Document not available"); return; }
    deskDb().collection(LINKS_COL).doc(m[1]).update({ clicks: admin.firestore.FieldValue.increment(1) }).catch(() => undefined);
    res.set({ "Content-Type": "application/pdf", "Content-Disposition": `${req.query.dl === "0" ? "inline" : "attachment"}; filename="shule-yangu-${m[1]}.pdf"` });
    res.send(pdf);
  } catch (e) {
    console.error("schoolDocLink", (e as Error).message);
    res.status(500).send("Something went wrong. Please try again.");
  }
});
