// signApi: the public signing page (pay.samuhia.co.ke/sign/<token>). The token says what may be done; an SMS code
// sent to the phone already on record proves who is doing it. Nothing else is trusted from the browser.
import * as admin from "firebase-admin";
import * as crypto from "crypto";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { REGION, plotDb, MYCHAMA_ID_PEPPER } from "../mychama/config";
import { sendHpSmsChecked } from "../mychama/sms";
import { BUNDLE_SECRETS } from "../secretsBundle";
import { feeDb } from "../schoolfees/db";
import { StampSpec, composeHtml, composePdf, readSlots, stampPng } from "./render";
import { EVENTS, PROFILES, Role, SIGN_DOCS, SIGN_TOKENS, STAMPS, SignDoc, Signer, hashOf } from "./store";

const fail = (code: "not-found" | "permission-denied" | "failed-precondition" | "invalid-argument" | "resource-exhausted", m: string): never => { throw new HttpsError(code, m); };
type Tok = { type: "doc" | "setup"; docId?: string; role?: Role; version?: string; signer?: Signer; org?: string; canEditStamp?: boolean; exp: number;
  otpHash?: string; otpExp?: number; otpTries?: number; otpSends?: number; otpAt?: number; sessHash?: string; sessExp?: number };

/** School setup links are written by the MyRegister functions into the MyRegister database ("r..." tokens). */
async function loadToken(raw: unknown): Promise<{ fs: admin.firestore.Firestore; ref: admin.firestore.DocumentReference; t: Tok }> {
  const token = typeof raw === "string" && /^[psr][A-Za-z0-9_-]{32}$/.test(raw) ? raw : fail("not-found", "This link is not valid.");
  const fs = token[0] === "r" ? feeDb() : plotDb();
  const ref = fs.collection(token[0] === "r" ? "signSessions" : SIGN_TOKENS).doc(hashOf(token));
  const t = (await ref.get()).data() as Tok | undefined;
  if (!t || t.exp < Date.now()) fail("not-found", "This link has expired. Ask for a new one.");
  return { fs, ref, t: t! };
}
async function loadDoc(t: Tok): Promise<SignDoc> {
  const d = (await plotDb().doc(`${SIGN_DOCS}/${t.docId}`).get()).data() as SignDoc | undefined;
  if (!d || d.version !== t.version) fail("failed-precondition", "This document was changed. Use the newest signing link.");
  if (d!.kind === "lease") {
    const l = (await plotDb().doc(`pmsLeases/${d!.refId}`).get()).data();
    if (!l || l.pdfStale || ["terminated", "renewed"].includes(l.status)) fail("failed-precondition", "This lease is being changed or has ended.");
  }
  if (d!.kind === "invoice" && (await plotDb().doc(`pmsLandlordInvoices/${d!.refId}`).get()).data()?.status !== "issued") fail("failed-precondition", "This invoice was cancelled.");
  return d!;
}
const phoneFor = async (t: Tok): Promise<string> => t.signer?.phone || (await loadDoc(t)).parties[t.role!]?.phone || fail("failed-precondition", "No phone number on record.");
const mask = (p: string): string => `${p.slice(0, 7)}***${p.slice(-3)}`;
const otpHash = (id: string, code: string): string => crypto.createHmac("sha256", MYCHAMA_ID_PEPPER.value()).update(`sign-otp:${id}:${code}`).digest("hex");
const org = (t: Tok, d?: SignDoc): string => t.org ?? `pms:${d!.rootId}`;
const profileRef = (o: string, uid: string) => plotDb().doc(`${PROFILES}/${o}__${uid}`);
const event = (data: Record<string, unknown>) => plotDb().doc(`${EVENTS}/${crypto.randomUUID()}`).set({ ...data, at: new Date().toISOString() });

/** A signature is the drawn PNG from the page's pad: small, PNG only, sane size. */
function signaturePng(v: unknown): string {
  const b = typeof v === "string" && v.length < 110_000 ? Buffer.from(v.replace(/^data:image\/png;base64,/, ""), "base64") : Buffer.alloc(0);
  if (b.length < 100 || b.length > 80_000 || b.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" || b.readUInt32BE(16) > 1000 || b.readUInt32BE(20) > 500) fail("invalid-argument", "Draw your signature again.");
  return b.toString("base64");
}
function stampSpec(v: any): StampSpec {
  const text = (x: unknown, max: number) => String(x ?? "").trim().slice(0, max).toUpperCase();
  const s: StampSpec = {
    template: ["circle", "oval", "rectangle"].includes(v?.template) ? v.template : fail("invalid-argument", "Pick a template."),
    color: ["blue", "red", "black", "purple"].includes(v?.color) ? v.color : "blue",
    top: text(v?.top, 36), center: text(v?.center, 18), bottom: text(v?.bottom, 36),
  };
  if (!s.top) fail("invalid-argument", "Enter the organisation name.");
  return s;
}

async function sign(t: Tok, x: any, meta: { ip: string; ua: string; phone: string }): Promise<{ link: string }> {
  const db = plotDb(); const before = await loadDoc(t); const role = t.role!;
  const name = String(x.name ?? "").trim().slice(0, 80), idNo = String(x.idNo ?? "").trim().slice(0, 30);
  if (name.length < 3 || idNo.length < 5) fail("invalid-argument", "Enter your full name and ID / passport / registration number.");
  const png = x.useSaved === true && t.signer ? String((await profileRef(org(t, before), t.signer.uid).get()).data()?.png ?? fail("failed-precondition", "No saved signature yet.")) : signaturePng(x.png);
  let stamp: string | undefined;
  if (x.stamp === true) {
    if (!t.signer?.canStamp) fail("permission-denied", "You may not apply the stamp.");
    stamp = String((await db.doc(`${STAMPS}/${org(t, before)}`).get()).data()?.png ?? fail("failed-precondition", "No stamp has been set up."));
  }
  const bucket = admin.storage().bucket();
  const original = before.kind === "lease" ? (await bucket.file(before.path).download())[0] : null;
  if (original) {
    const { PDFDocument } = await import("pdf-lib");
    if (!readSlots((await PDFDocument.load(original)).getKeywords()).length) fail("failed-precondition", "This copy has no signing spaces. Ask for it to be issued again.");
  }
  const ref = db.doc(`${SIGN_DOCS}/${before.id}`);
  const doc = await db.runTransaction(async (tx) => {
    const d = (await tx.get(ref)).data() as SignDoc;
    if (d.version !== t.version) fail("failed-precondition", "This document was changed.");
    const prior = d.parties[role]!.signed;   // a stamp applied on issue, without a signature, can still be signed
    if (prior?.png) fail("failed-precondition", "This has already been signed.");
    const kept = stamp ?? prior?.stamp;
    d.parties[role]!.signed = { name, idNo, png, ...(kept ? { stamp: kept } : {}), at: new Date().toISOString(), ...meta };
    tx.update(ref, { [`parties.${role}.signed`]: d.parties[role]!.signed });
    return d;
  });
  const count = Object.values(doc.parties).filter((p) => p?.signed?.png).length;
  const pdf = original ? await composePdf(original, doc) : await composeHtml((await bucket.file(doc.htmlPath!).download())[0].toString(), doc);
  const signedPath = doc.path.replace(/\.pdf$/, `.signed-${doc.version}-${count}.pdf`);
  await bucket.file(signedPath).save(pdf, { contentType: "application/pdf", resumable: false });
  const state = count === Object.keys(doc.parties).length ? "SIGNED" : "PARTLY-SIGNED";
  await db.runTransaction(async (tx) => {
    const d = (await tx.get(ref)).data() as SignDoc;
    if (d.version !== doc.version || (d.signedCount ?? 0) > count) return;
    tx.update(ref, { signedPath, signedCount: count, sha256: hashOf(pdf) });
    tx.set(db.doc(`leaseLinks/${d.linkCode}`), { signedPath, signedState: state }, { merge: true });
  });
  const target = db.doc(`${{ lease: "pmsLeases", landlord: "pmsLandlords", invoice: "pmsLandlordInvoices" }[doc.kind]}/${doc.refId}`);
  await target.update({ [`signing.${role}`]: new Date().toISOString() }).catch((e) => console.error("sign flag", (e as Error).message));
  await event({ action: "signed", docId: doc.id, version: doc.version, role, name, stamped: !!stamp, sha256: hashOf(pdf), ...meta });
  const link = `${process.env.LEASE_LINK_BASE || "https://pay.samuhia.co.ke/l"}/${doc.linkCode}`;
  await sendHpSmsChecked(meta.phone, `You signed ${doc.title}. Download: ${link} . If this was not you, contact your agent now.`).catch(() => false);
  return { link };
}

export const signApi = onCall({ region: REGION, cors: true, memory: "2GiB", timeoutSeconds: 120, maxInstances: 10, secrets: BUNDLE_SECRETS }, async (req): Promise<Record<string, unknown>> => {
  const x = (req.data ?? {}) as Record<string, any>; const op = String(x.op ?? ""); const db = plotDb();
  const { fs, ref, t } = await loadToken(x.token);

  if (op === "open") {
    const d = t.type === "doc" ? await loadDoc(t) : undefined;
    return { type: t.type, phone: mask(await phoneFor(t)), title: d?.title ?? "Signature and stamp" };
  }
  if (op === "otp") {
    const phone = await phoneFor(t); const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
    await fs.runTransaction(async (tx) => {
      const c = (await tx.get(ref)).data() as Tok;
      if ((c.otpSends ?? 0) >= 5 || Date.now() - (c.otpAt ?? 0) < 60_000) fail("resource-exhausted", "Wait a minute, or ask for a new link.");
      tx.update(ref, { otpHash: otpHash(ref.id, code), otpExp: Date.now() + 300_000, otpTries: 0, otpSends: (c.otpSends ?? 0) + 1, otpAt: Date.now() });
    });
    if (!(await sendHpSmsChecked(phone, `${code} is your signing code. It expires in 5 minutes. Do not share it.`))) fail("failed-precondition", "The SMS could not be sent. Try again.");
    return { ok: true };
  }
  if (op === "verify") {
    const session = crypto.randomBytes(24).toString("base64url");
    const ok = await fs.runTransaction(async (tx) => {
      const c = (await tx.get(ref)).data() as Tok;
      if (!c.otpHash || (c.otpExp ?? 0) < Date.now() || (c.otpTries ?? 0) >= 5) return false;
      if (c.otpHash !== otpHash(ref.id, String(x.code ?? ""))) { tx.update(ref, { otpTries: (c.otpTries ?? 0) + 1 }); return false; }
      tx.update(ref, { otpHash: null, sessHash: hashOf(session), sessExp: Date.now() + 15 * 60_000 }); return true;
    });
    if (!ok) fail("permission-denied", "Wrong or expired code.");
    const d = t.type === "doc" ? await loadDoc(t) : undefined;
    const o = t.signer ? org(t, d) : null;
    const [profile, stamp] = o ? await Promise.all([profileRef(o, t.signer!.uid).get(), db.doc(`${STAMPS}/${o}`).get()]) : [null, null];
    const pdfLink = d ? `${process.env.LEASE_LINK_BASE || "https://pay.samuhia.co.ke/l"}/${d.linkCode}?dl=0` : null;
    return { session, type: t.type, pdfLink, name: t.signer?.name ?? d?.parties[t.role!]?.name ?? "", signed: !!d?.parties[t.role!]?.signed?.png,
      savedSignature: profile?.data()?.png ?? null, stamp: stamp?.data() ? { png: stamp.data()!.png, spec: stamp.data()!.spec, applyUid: stamp.data()!.applyUid === t.signer?.uid } : null,
      canStamp: !!t.signer?.canStamp, canEditStamp: !!t.canEditStamp, isSchool: !!t.org?.startsWith("school:") };
  }

  // Everything below needs the code to have been entered in this browser.
  if (!t.sessHash || (t.sessExp ?? 0) < Date.now() || hashOf(String(x.session ?? "")) !== t.sessHash) fail("permission-denied", "Your session ended. Enter a new code.");
  const phone = await phoneFor(t);
  const meta = { ip: String(req.rawRequest?.headers["x-forwarded-for"] ?? req.rawRequest?.ip ?? "").split(",")[0].slice(0, 60), ua: String(req.rawRequest?.headers["user-agent"] ?? "").slice(0, 200), phone };

  if (op === "sign" && t.type === "doc") {
    if (x.confirm !== true) fail("invalid-argument", "Confirm before signing.");
    const out = await sign(t, x, meta); await ref.update({ sessHash: null }); return out;
  }
  if (t.type !== "setup" || !t.signer || !t.org) fail("permission-denied", "This link cannot change settings.");
  const who = { org: t.org!, uid: t.signer!.uid, ...meta };
  if (op === "saveSignature") {
    if (x.confirm !== true) fail("invalid-argument", "Confirm before saving.");
    await profileRef(t.org!, t.signer!.uid).set({ png: signaturePng(x.png), updatedAt: Date.now(), phone });
    await event({ action: "signature.saved", ...who }); return { ok: true };
  }
  if (!t.canEditStamp) fail("permission-denied", "Only the account owner can change the stamp.");
  if (op === "previewStamp") return { png: await stampPng(stampSpec(x.spec)) };
  if (op === "saveStamp") {
    if (x.confirm !== true) fail("invalid-argument", "Confirm before saving.");
    const spec = stampSpec(x.spec); const png = await stampPng(spec);
    await db.doc(`${STAMPS}/${t.org}`).set({ spec, png, updatedAt: Date.now(), updatedBy: t.signer!.uid, ...(t.org!.startsWith("school:") && x.applyToSchoolDocs === true ? { applyUid: t.signer!.uid } : {}) });
    await event({ action: "stamp.saved", spec, ...who }); return { png };
  }
  if (op === "removeStamp") { await db.doc(`${STAMPS}/${t.org}`).delete(); await event({ action: "stamp.removed", ...who }); return { ok: true }; }
  return fail("invalid-argument", "Unknown op.");
});
