// Landlord invoices (agency / internal management).
//   pmsInvoice (staff)  caps | properties | list | get | save | preview | issue | send | pay | reverse | queueRent | unqueueRent | advance | void | signLink | signSetup
//   pmsInvoiceSync      when rent is deducted (pmsLandlords.deductions changes) the linked invoices and PDFs update
// Collections (server-only): pmsLandlordInvoices, pmsLandlordAdvances/{root}_{property}, pmsInvoiceCounters/{root}; links reuse leaseLinks.
import * as admin from "firebase-admin";
import { randomInt, randomUUID } from "crypto";
import * as QRCode from "qrcode";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { onDocumentUpdated } from "firebase-functions/v2/firestore";
import { REGION, plotDb } from "../mychama/config";
import { BUNDLE_SECRETS } from "../secretsBundle";
import { actorRef, forbidden, requireRole, resolveActor, str, type Actor } from "../pmsMultiUser/authz";
import { auditEntry } from "../pmsMultiUser/audit";
import { nowIso, refundTokens, reserveTokens, sendSms } from "../pmsMultiUser/notify";
import { HO_OFFICE_ID } from "../pmsMultiUser/types";
import { emailHtml, isEmail, sendEmail } from "../email/brevo";
import { docId, orgKey, partyLink, registerSignDoc, saveHtml, setupLink, SIGN_DOCS, type SignDoc } from "../signing/store";
import { staffSigner } from "../signing/staff";
import { autoSign } from "../signing/auto";
import { composeHtml } from "../signing/render";
import { docFileName } from "../lease/fileName";
import { capQueued, emailAllowed, manualMinor, queuedMinor, stateOf, takenMinor, totals, ledger, thirdOf, type Ded, type Inv, type Item, type Payment, type Payout } from "./calc";
import { invoiceHtml, type Doc, type Issuer } from "./html";

const INV = "pmsLandlordInvoices", ADV = "pmsLandlordAdvances", RECS = "pmsLandlords", LINKS = "leaseLinks";
const LINK_BASE = (process.env.LEASE_LINK_BASE || "https://pay.samuhia.co.ke/l").replace(/\/+$/, "");
const STAFF = ["owner", "office_admin", "manager", "agent"] as const, MANAGE = ["owner", "office_admin", "manager"] as const;
const METHODS = ["mpesa", "bank", "cash", "cheque", "rent_deduction", "advance"];
type Rec = Record<string, any>;
type Db = admin.firestore.Firestore;
const today = (): string => new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
const isDate = (s: unknown): boolean => /^\d{4}-\d{2}-\d{2}$/.test(String(s));
const text = (v: unknown, max: number): string => String(v ?? "").trim().slice(0, max);
const bad = (m: string): never => { throw new HttpsError("invalid-argument", m); };
const stop = (m: string): never => { throw new HttpsError("failed-precondition", m); };
const minor = (v: unknown): number => { const n = Math.round(Number(v) * 100); return Number.isFinite(n) && n > 0 && n <= 1e11 ? n : bad("Enter a valid amount."); };
const kes = (m: number): string => `KES ${(m / 100).toLocaleString("en-KE", { maximumFractionDigits: 2 })}`;
const balanceOf = (i: Rec): number => Math.max(0, i.totalMinor - manualMinor(i.payments) - i.deductedMinor);
const view = (i: Rec): Rec => ({ ...i, history: undefined, balanceMinor: balanceOf(i), state: stateOf(i.status, i.totalMinor, i.totalMinor - balanceOf(i), i.dueDate, today()), link: i.shortCode ? `${LINK_BASE}/${i.shortCode}` : null });
const advRef = (db: Db, i: Rec) => db.doc(`${ADV}/${i.rootId}_${i.propertyId}`);
const recRef = (db: Db, i: Rec) => db.doc(`${RECS}/${i.rootId}_${i.propertyId}`);

async function issuer(db: Db, i: Rec): Promise<Issuer> {
  const root: Rec = (await db.doc(`users/${i.rootId}`).get()).data() ?? {}, brand: Rec = (await recRef(db, i).get()).data()?.brand ?? {};
  const internal = root.internal === true;
  return { name: internal ? "SAMUHIA" : String(brand.displayName || root.businessName || root.companyName || root.name || "Property Management"),
    address: String(brand.address || root.address || ""), phone: String(brand.phone || root.phone || ""), email: internal ? "sales@samuhia.co.ke" : String(brand.email || root.email || ""),
    pin: String(root.kraPin || ""), accent: internal ? "#7A3E8E" : String(brand.accent || ""), logo: internal ? "" : String(brand.logo || "") };
}
const render = async (db: Db, i: Rec, link: string): Promise<string> => invoiceHtml(i as Doc, await issuer(db, i), link ? await QRCode.toDataURL(link, { margin: 0 }) : "", link);
const toPdf = (html: string, sd?: SignDoc): Promise<Buffer> => composeHtml(html, sd ?? ({ parties: {} } as unknown as SignDoc));

async function linkCode(db: Db, i: Rec): Promise<string> {
  if (i.shortCode) return i.shortCode;
  const abc = "abcdefghjkmnpqrstuvwxyz23456789";
  for (let n = 0; n < 5; n++) {
    const code = Array.from({ length: 10 }, () => abc[randomInt(abc.length)]).join("");
    try { await db.doc(`${LINKS}/${code}`).create({ code, kind: "landlordInvoice", rootId: i.rootId, path: `landlordInvoices/${i.rootId}/${i.id}.pdf`, clicks: 0, createdAt: nowIso() }); await db.doc(`${INV}/${i.id}`).update({ shortCode: code }); return code; }
    catch (e: any) { if (e?.code !== 6) throw e; }
  }
  throw new HttpsError("internal", "Could not allocate a link.");
}
/** Writes the current PDF. newVersion = the billed content changed, so earlier signatures no longer apply. */
async function publish(db: Db, id: string, newVersion = false, signAs?: Actor): Promise<{ inv: Rec; bytes: Buffer }> {
  const inv = (await db.doc(`${INV}/${id}`).get()).data() as Rec;
  inv.shortCode = await linkCode(db, inv);
  const path = `landlordInvoices/${inv.rootId}/${id}.pdf`, htmlPath = path.replace(/pdf$/, "html"), link = `${LINK_BASE}/${inv.shortCode}`;
  const html = await render(db, inv, link); await saveHtml(htmlPath, html);
  const sref = db.doc(`${SIGN_DOCS}/${docId("invoice", id)}`);
  let sd = (await sref.get()).data() as SignDoc | undefined;
  if (newVersion || !sd) {
    const agency = (await issuer(db, inv)).name;
    await registerSignDoc({ id: docId("invoice", id), kind: "invoice", refId: id, rootId: inv.rootId, officeId: inv.officeId, title: `invoice ${inv.number}`, linkCode: inv.shortCode, path, htmlPath,
      parties: { landlord: { name: inv.landlord.name, phone: inv.landlord.phone }, agency: { name: agency, phone: "" } } });
    sd = (await sref.get()).data() as SignDoc;
    await db.doc(`${INV}/${id}`).update({ signing: {} }); inv.signing = {};
  }
  if (signAs && (await autoSign(docId("invoice", id), signAs, false)).signed) inv.signing = { ...inv.signing, agency: nowIso() };
  sd = (await sref.get()).data() as SignDoc;
  const bytes = await toPdf(html, sd);
  await admin.storage().bucket().file(path).save(bytes, { contentType: "application/pdf", resumable: false });
  const signed = Object.values(sd.parties).filter((p) => p?.signed?.png).length;
  await db.doc(`${LINKS}/${inv.shortCode}`).set({ path, signedPath: signed ? path : null, signedState: signed ? (signed > 1 ? "SIGNED" : "PARTLY-SIGNED") : null,
    filename: docFileName((await issuer(db, inv)).name, "Invoice", inv.propertyName, inv.number) }, { merge: true });
  return { inv, bytes };
}

/** One transaction over invoice + landlord record + advance balance, so money can never be counted twice. */
async function mutate(db: Db, id: string, fn: (inv: Rec, deds: Ded[], adv: number) => { inv?: Rec; deds?: Ded[]; advDelta?: number }, touches: boolean): Promise<void> {
  await db.runTransaction(async (t) => {
    const ref = db.doc(`${INV}/${id}`); const inv = (await t.get(ref)).data() as Rec;
    const rref = recRef(db, inv), aref = advRef(db, inv);
    const rec = (await t.get(rref)).data(), adv = Number((await t.get(aref)).data()?.balanceMinor) || 0;
    const deds: Ded[] = rec?.deductions ?? [];
    // A tenant's rent charge in flight has already planned how much to take; changing the deduction now could over-collect.
    const busy = Object.values((rec?.reservations ?? {}) as Rec).some((v: any) => Date.now() - Number(v.at) < 30 * 60_000 && v.applied.some((x: any) => inv.deductionIds.includes(x.id)));
    if (touches && busy) stop("A rent payment that covers this invoice is in progress. Try again in 30 minutes.");
    inv.deductedMinor = takenMinor(deds, inv.deductionIds);
    inv.deductedThirdMinor = takenMinor(deds.filter((x) => x.flag === "third_party"), inv.deductionIds);
    const out = fn(inv, deds, adv);
    t.update(ref, { deductedMinor: inv.deductedMinor, deductedThirdMinor: inv.deductedThirdMinor, ...(out.inv ?? {}), updatedAt: nowIso() });
    if (out.deds && rec) t.update(rref, { deductions: out.deds, updatedAt: nowIso() });
    if (out.advDelta) t.set(aref, { balanceMinor: adv + out.advDelta, rootId: inv.rootId, propertyId: inv.propertyId, updatedAt: nowIso() }, { merge: true });
  });
}

const payByOf = (i: Rec, deds: Ded[]): string => i.payBy ?? (queuedMinor(deds, i.deductionIds) > 0 ? "rent" : "direct");
const needAgreement = async (db: Db, i: Rec): Promise<void> => { if ((await recRef(db, i).get()).data()?.status !== "active") stop("This property has no active landlord agreement to deduct under."); };
/** Makes the rent queue match "pay by": the whole balance for rent, nothing for direct. Direct part-payments shrink it. */
async function syncQueue(db: Db, id: string): Promise<void> {
  const i = (await db.doc(`${INV}/${id}`).get()).data() as Rec, rec = (await recRef(db, i).get()).data();
  const deds: Ded[] = rec?.deductions ?? [];
  const want = (x: Rec, ds: Ded[]): number => (x.status === "issued" && payByOf(x, ds) === "rent" ? balanceOf(x) : 0);
  await mutate(db, id, (x, ds) => {
    const target = want(x, ds), queued = queuedMinor(ds, x.deductionIds), payBy = payByOf(x, ds);
    if (queued > target) return { deds: capQueued(ds, x.deductionIds, target), inv: { payBy } };
    const add = target - queued;
    if (!add || rec?.status !== "active") return { inv: { payBy } };
    const third = thirdOf(x as any), own = x.totalMinor - third;
    const queuedThird = queuedMinor(ds.filter((q) => q.flag === "third_party"), x.deductionIds);
    const t = Math.min(add, Math.max(0, third - (x.totalMinor - balanceOf(x)) - queuedThird));
    const mk = (amt: number, flag: "agency_fee" | "third_party", label: string, vat: number): Ded & { vatRate: number } =>
      ({ id: `inv${randomUUID().slice(0, 10)}`, label, flag, vatRate: vat, totalMinor: amt, remainingMinor: amt, createdAt: nowIso(), status: "open" });
    const more = [...(t > 0 ? [mk(t, "third_party", `Invoice ${x.number} (third party)`, 0)] : []),
      ...(add - t > 0 ? [mk(add - t, "agency_fee", `Invoice ${x.number}`, own > 0 ? x.vatMinor / own : 0)] : [])];
    return { deds: [...ds, ...more], inv: { payBy, deductionIds: [...x.deductionIds, ...more.map((m) => m.id)] } };
  }, queuedMinor(deds, i.deductionIds) > want(i, deds));
}

async function deliver(db: Db, inv: Rec, bytes: Buffer, channels: string[], mayEmail: boolean): Promise<{ sms?: boolean; email?: boolean }> {
  const out: { sms?: boolean; email?: boolean } = {};
  const from = (await issuer(db, inv)).name, link = `${LINK_BASE}/${inv.shortCode}`, bal = balanceOf(inv);
  const signUrl = inv.signing?.landlord ? null : await partyLink(docId("invoice", inv.id), "landlord");
  if (channels.includes("sms") && inv.landlord.phone) {
    const msg = `${from}: invoice ${inv.number} for ${inv.propertyName}, ${kes(inv.totalMinor)}, balance ${kes(bal)}. Download: ${link}${signUrl ? ` Sign: ${signUrl}` : ""}`;
    const n = Math.max(1, Math.ceil(msg.length / 144));
    out.sms = false;
    if (await reserveTokens(db, inv.rootId, inv.officeId, n)) { out.sms = await sendSms(inv.landlord.phone, msg, { product: "landlord", ref: inv.id }); if (!out.sms) await refundTokens(db, inv.rootId, inv.officeId, n); }
  }
  if (channels.includes("email") && mayEmail && isEmail(inv.landlord.email)) {
    const subject = `Invoice ${inv.number} from ${from} - ${inv.propertyName}`;
    const lines = [`Dear ${inv.landlord.name},`, `Please find attached invoice ${inv.number} for ${inv.propertyName}.`, ...(signUrl ? [`To sign online: ${signUrl}`] : []), `Regards, ${from}`];
    const rows: [string, string][] = [["Total", kes(inv.totalMinor)], ["Balance due", kes(bal)], ["Due date", inv.dueDate]];
    out.email = await sendEmail(db, { to: inv.landlord.email, subject, text: [...lines, ...rows.map((r) => r.join(": ")), link].join("\n"), html: emailHtml(subject, lines, { rows, cta: { label: "Download invoice", url: link } }), attachments: [{ name: `${inv.number}.pdf`, content: bytes }], tag: "invoice" });
  }
  return out;
}

function readForm(d: Rec, vatRegistered: boolean): Rec {
  const items: Item[] = (Array.isArray(d.items) ? d.items : []).slice(0, 60).map((x: Rec) => ({
    description: str(String(x?.description ?? ""), "item description", 120), detail: text(x?.detail, 200),
    qty: Number(x?.qty) > 0 && Number(x.qty) <= 100000 ? Math.round(Number(x.qty) * 100) / 100 : bad("Quantity must be above 0."), unitMinor: minor(x?.unitPrice),
    kind: ["goods", "service", "third_party"].includes(x?.kind) ? x.kind : "service", payee: text(x?.payee, 120),
    // A pass-through carries none of our VAT, and an unregistered business charges none.
    vat: x?.kind === "third_party" || !vatRegistered ? "none" : ["inclusive", "exclusive", "exempt"].includes(x?.vat) ? x.vat : "inclusive" }));
  if (items.some((i) => i.kind === "third_party" && !i.payee)) bad("Name who is paid on each third-party line.");
  if (!items.length) bad("Add at least one item.");
  const vatPct = Math.min(30, Math.max(0, Number(d.vatPct) || 0));
  const phone = text(d.landlord?.phone, 20).replace(/[\s-]/g, "").replace(/^0(?=[17]\d{8}$)/, "+254"), email = text(d.landlord?.email, 120).toLowerCase();
  if (phone && !/^\+\d{8,15}$/.test(phone)) bad("Landlord phone is not valid.");
  if (email && !isEmail(email)) bad("Landlord email is not valid.");
  return { items, vatPct, ...totals(items, vatPct), dueDate: isDate(d.dueDate) ? d.dueDate : bad("Pick a due date."), notes: text(d.notes, 1000), payTo: text(d.payTo, 400),
    ...(d.payBy === "rent" || d.payBy === "direct" ? { payBy: d.payBy } : {}),
    feeType: items.every((i) => i.kind === "third_party") ? "third_party" : "agency_fee",
    landlord: { name: str(String(d.landlord?.name ?? ""), "landlord name", 120), phone, email, kraPin: text(d.landlord?.kraPin, 20) } };
}

export const pmsInvoice = onCall({ region: REGION, memory: "2GiB", timeoutSeconds: 180, maxInstances: 10, cors: true, secrets: BUNDLE_SECRETS },
  async (req): Promise<Record<string, unknown>> => {
    const db = plotDb(); const a: Actor = await resolveActor(db, req.auth); requireRole(a, ...STAFF);
    if (a.root.internal !== true && a.root.accountType !== "agency") stop("Landlord invoices are for agency and internal management accounts.");
    const d = (req.data ?? {}) as Rec; const op = String(d.op ?? "");
    const mayEmail = emailAllowed(a.root);
    const mine = (x: Rec): boolean => a.role === "owner" || x.officeId === a.officeId;
    const property = async (propertyId: unknown) => {
      const pid = str(String(propertyId ?? ""), "propertyId", 40); const p = (await db.doc(`users/${a.rootId}/properties/${pid}`).get()).data();
      if (!p) throw new HttpsError("not-found", "Property not found."); const officeId = String(p.officeId || HO_OFFICE_ID); if (!mine({ officeId })) throw forbidden();
      return { pid, p, officeId };
    };
    const load = async (): Promise<Rec> => {
      const i = (await db.doc(`${INV}/${str(String(d.id ?? ""), "id", 60)}`).get()).data();
      if (!i || i.rootId !== a.rootId) throw new HttpsError("not-found", "Invoice not found."); if (!mine(i)) throw forbidden();
      return i;
    };
    const audit = async (i: Rec, what: string) => { const e = auditEntry(db, a.rootId, { actor: actorRef(a), officeId: i.officeId, action: `invoice.${op}`, entity: { kind: "landlordInvoice", id: i.id } as any, summary: `${what} ${i.number} ${i.propertyName}` } as any); await e.ref.set(e.data); };
    const done = async (id: string) => ({ invoice: view((await db.doc(`${INV}/${id}`).get()).data()!) });

    if (op === "caps") return { email: mayEmail, canManage: (MANAGE as readonly string[]).includes(a.role), owner: a.role === "owner", vatRegistered: a.root.vatRegistered === true };
    if (op === "properties") {
      const [ps, rs, as] = await Promise.all([db.collection(`users/${a.rootId}/properties`).limit(500).get(),
        db.collection(RECS).where("rootId", "==", a.rootId).limit(1000).get(), db.collection(ADV).where("rootId", "==", a.rootId).limit(1000).get()]);
      const rec = new Map(rs.docs.map((x) => [String(x.data().propertyId), x.data()])), adv = new Map(as.docs.map((x) => [String(x.data().propertyId), Number(x.data().balanceMinor) || 0]));
      return { properties: ps.docs.filter((x) => mine({ officeId: String(x.data().officeId || HO_OFFICE_ID) })).map((x) => {
        const p = x.data(), r = rec.get(x.id);
        return { id: x.id, name: String(p.name || "Property"), agreement: r?.status === "active", advanceMinor: adv.get(x.id) ?? 0,
          landlord: { name: r?.landlord.name ?? p.landlordName ?? "", phone: r?.landlord.phone ?? p.landlordPhone ?? "", email: r?.landlord.email ?? p.landlordEmail ?? "", kraPin: r?.landlord.kraPin ?? p.landlordKraPin ?? "" } };
      }) };
    }
    if (op === "list") {
      const s = await db.collection(INV).where("rootId", "==", a.rootId).limit(2000).get();
      return { invoices: s.docs.map((x) => x.data()).filter(mine).sort((x, y) => y.createdAt.localeCompare(x.createdAt)).map(view) };
    }
    if (op === "get") { const i = await load(); return { invoice: { ...view(i), queuedMinor: queuedMinor((await recRef(db, i).get()).data()?.deductions ?? [], i.deductionIds) } }; }
    if (op === "preview") {
      const i = await load();
      const bytes = i.status === "draft" ? await toPdf(await render(db, i, "")) : (await publish(db, i.id)).bytes;
      return { name: `${i.number}.pdf`, pdf: bytes.toString("base64") };
    }

    requireRole(a, ...MANAGE);
    if (op === "vatSetting") {
      if (a.role !== "owner") throw forbidden();
      await db.doc(`users/${a.rootId}`).set({ vatRegistered: d.on === true }, { merge: true });
      return { vatRegistered: d.on === true };
    }
    if (op === "ledger") {
      const month = /^\d{4}-\d{2}$/.test(String(d.month)) ? String(d.month) : bad("Pick a month.");
      const s = await db.collection(INV).where("rootId", "==", a.rootId).limit(2000).get();
      const list = s.docs.map((x) => x.data()).filter((x) => mine(x) && (!d.officeId || x.officeId === d.officeId)).map((x) => ({ ...x, landlordName: x.landlord.name }) as unknown as Inv);
      const cs = await db.collection("pmsLandlordLedger").where("rootId", "==", a.rootId).limit(5000).get();
      const cuts = cs.docs.flatMap((x) => { const r = x.data(); return ((r.applied ?? []) as Rec[]).map((p) => ({ label: String(p.label), amountMinor: Number(p.amountMinor) || 0, vatMinor: p.vatMinor, date: String(r.createdAt ?? "").slice(0, 10), ref: String(r.reference ?? "") })); });
      const av = await db.collection(ADV).where("rootId", "==", a.rootId).limit(1000).get();
      const byProp = new Map(s.docs.map((x) => [String(x.data().propertyId), x.data()]));
      const advances = av.docs.flatMap((x) => {
        const p = String(x.data().propertyId), i = byProp.get(p);
        if (a.role !== "owner" && (!i || !mine(i))) return [];
        if (d.officeId && i?.officeId !== d.officeId) return [];
        return ((x.data().entries ?? []) as Rec[]).map((e) => ({ property: String(i?.propertyName ?? p), from: String(i?.landlord.name ?? "Landlord"), date: String(e.at ?? "").slice(0, 10), amountMinor: Number(e.amountMinor) || 0, ref: String(e.ref ?? "") }));
      });
      return ledger(list, month, a.root.internal === true ? "SAMUHIA" : "Us", cuts, advances);
    }
    if (op === "save") {
      const form = readForm(d, a.root.vatRegistered === true);
      if (form.payBy === "rent") await needAgreement(db, { rootId: a.rootId, propertyId: d.id ? (await load()).propertyId : (await property(d.propertyId)).pid });
      if (!d.id) {
        const { pid, p, officeId } = await property(d.propertyId); const id = randomUUID();
        await db.doc(`${INV}/${id}`).set({ id, rootId: a.rootId, officeId, propertyId: pid, propertyName: String(p.name || "Property").slice(0, 120), ...form,
          number: "DRAFT", status: "draft", issuedOn: "", payments: [], deductionIds: [], deductedMinor: 0, version: 1, history: [], signing: {}, shortCode: null, createdBy: actorRef(a), createdAt: nowIso(), updatedAt: nowIso() });
        return done(id);
      }
      const old = await load(); if (old.status === "void") stop("This invoice is void.");
      const changed = old.status === "issued" && JSON.stringify([old.items, old.vatPct, old.landlord, old.dueDate, old.notes, old.payTo]) !== JSON.stringify([form.items, form.vatPct, form.landlord, form.dueDate, form.notes, form.payTo]);
      await mutate(db, old.id, (inv, deds) => {
        if (form.totalMinor < manualMinor(inv.payments) + inv.deductedMinor) stop("The total cannot be less than what has already been paid.");
        const out = ((inv.payouts ?? []) as Payout[]).filter((p) => !p.reversed && p.kind === "third_party").reduce((s, p) => s + p.amountMinor, 0);
        if (out > thirdOf(form as any)) stop("Third-party lines cannot be less than what has already been paid out.");
        if (!changed) return { inv: form };
        // The landlord agreed to the earlier amount: unqueue, and let staff queue the new balance.
        return { deds: capQueued(deds, inv.deductionIds, 0), inv: { ...form, version: inv.version + 1,
          history: [...inv.history.slice(-9), { version: inv.version, items: inv.items, totalMinor: inv.totalMinor, at: nowIso(), by: actorRef(a) }] } };
      }, changed);
      await syncQueue(db, old.id);
      if (changed) { await publish(db, old.id, true, a); await audit(old, "Edited"); }
      return done(old.id);
    }
    if (op === "advance") {
      const { pid } = await property(d.propertyId); const amt = minor(d.amount), ref = db.doc(`${ADV}/${a.rootId}_${pid}`);
      await db.runTransaction(async (t) => {
        const x = (await t.get(ref)).data() ?? {};
        t.set(ref, { rootId: a.rootId, propertyId: pid, balanceMinor: (Number(x.balanceMinor) || 0) + amt, entries: [...(x.entries ?? []).slice(-199), { amountMinor: amt, ref: text(d.ref, 60), at: nowIso(), by: actorRef(a) }] }, { merge: true });
      });
      return { ok: true };
    }
    if (op === "signSetup") {
      const signer = await staffSigner(db, a, req.auth!.token as Record<string, unknown>);
      return { url: await setupLink(orgKey("pms", a.rootId), signer, a.role === "owner") };
    }

    const inv = await load();
    if (op === "issue") {
      if (inv.status !== "draft") stop("Already issued.");
      if (inv.payBy === "rent") await needAgreement(db, inv);
      await db.runTransaction(async (t) => {
        const ref = db.doc(`${INV}/${inv.id}`), cref = db.doc(`pmsInvoiceCounters/${a.rootId}`);
        if ((await t.get(ref)).data()?.status !== "draft") stop("Already issued.");
        const n = (Number((await t.get(cref)).data()?.n) || 0) + 1;
        t.set(cref, { n }); t.update(ref, { number: `INV-${today().slice(0, 4)}-${String(n).padStart(5, "0")}`, status: "issued", issuedOn: today(), updatedAt: nowIso() });
      });
      await syncQueue(db, inv.id);
      const { inv: fresh } = await publish(db, inv.id, true, a); await audit(fresh, "Issued"); return done(inv.id);
    }
    if (inv.status !== "issued") stop(inv.status === "draft" ? "Issue the invoice first." : "This invoice is void.");
    if (op === "send") {
      const channels: string[] = Array.isArray(d.channels) ? d.channels.map(String) : [];
      if (channels.includes("email") && !mayEmail) throw new HttpsError("permission-denied", "Email is available on Enterprise and Custom plans.");
      const { inv: fresh, bytes } = await publish(db, inv.id, false, a);
      const sent = await deliver(db, fresh, bytes, channels, mayEmail); await audit(fresh, "Sent");
      return { sent };
    }
    if (op === "signLink") {
      const url = await partyLink(docId("invoice", inv.id), "agency", await staffSigner(db, a, req.auth!.token as Record<string, unknown>));
      return { url: url ?? stop("Signing link could not be created.") };
    }
    if (op === "pay") {
      const method = METHODS.includes(d.method) ? String(d.method) : bad("Pick a payment method."), amt = minor(d.amount);
      await mutate(db, inv.id, (i, deds, adv) => {
        if (i.status !== "issued") stop("This invoice cannot take payments.");
        const bal = balanceOf(i); if (amt > bal) bad(`Balance is only ${kes(bal)}.`);
        if (method === "advance" && amt > adv) bad(`Advance held is only ${kes(adv)}.`);
        const p: Payment = { id: randomUUID().slice(0, 8), date: isDate(d.date) ? String(d.date) : today(), method, amountMinor: amt, ref: text(d.ref, 60), by: a.uid, at: nowIso() };
        return { inv: { payments: [...i.payments, p] }, deds: capQueued(deds, i.deductionIds, bal - amt), advDelta: method === "advance" ? -amt : 0 };
      }, true);
    } else if (op === "reverse") {
      await mutate(db, inv.id, (i) => {
        const p = (i.payments as Payment[]).find((x) => x.id === d.paymentId && !x.reversed) ?? bad("Payment not found.");
        return { inv: { payments: i.payments.map((x: Payment) => (x.id === p.id ? { ...x, reversed: `${nowIso()} ${a.uid}` } : x)) }, advDelta: p.method === "advance" ? p.amountMinor : 0 };
      }, false);
    } else if (op === "payout") {
      const amt = minor(d.amount), vat = d.inputVat ? minor(d.inputVat) : 0;
      const p: Payout = { id: randomUUID().slice(0, 8), kind: d.kind === "supplier" ? "supplier" : "third_party", date: isDate(d.date) ? String(d.date) : today(),
        to: str(String(d.to ?? ""), "who was paid", 120), method: ["mpesa", "bank", "cash", "cheque"].includes(d.method) ? d.method : bad("Pick how it was paid."),
        ref: text(d.ref, 60), amountMinor: amt, inputVatMinor: d.kind === "supplier" && a.root.vatRegistered === true && vat < amt ? vat : 0, etimsRef: text(d.etimsRef, 60), by: a.uid, at: nowIso() };
      await mutate(db, inv.id, (i) => {
        const done = ((i.payouts ?? []) as Payout[]).filter((x) => !x.reversed && x.kind === "third_party").reduce((s, x) => s + x.amountMinor, 0);
        if (p.kind === "third_party" && done + amt > thirdOf(i as any)) bad(`Only ${kes(Math.max(0, thirdOf(i as any) - done))} of third-party lines is left to pay.`);
        return { inv: { payouts: [...(i.payouts ?? []), p] } };
      }, false);
    } else if (op === "reversePayout") {
      await mutate(db, inv.id, (i) => ({ inv: { payouts: ((i.payouts ?? []) as Payout[]).map((x) => (x.id === d.payoutId && !x.reversed ? { ...x, reversed: `${nowIso()} ${a.uid}` } : x)) } }), false);
    } else if (op === "queueRent" || op === "unqueueRent") {
      if (op === "queueRent") await needAgreement(db, inv);
      const payBy = op === "queueRent" ? "rent" : "direct";
      // Dropping a queue is refused while a rent payment covering it is in progress.
      await mutate(db, inv.id, () => ({ inv: { payBy } }), op === "unqueueRent");
    } else if (op === "void") {
      const reason = str(String(d.reason ?? ""), "reason", 200);
      await mutate(db, inv.id, (i, deds) => {
        if (manualMinor(i.payments) + i.deductedMinor > 0) stop("Reverse the payments first. An invoice with money deducted from rent cannot be voided.");
        if (((i.payouts ?? []) as Payout[]).some((p) => !p.reversed)) stop("Reverse the payouts first.");
        return { deds: capQueued(deds, i.deductionIds, 0), inv: { status: "void", voidReason: reason } };
      }, true);
    } else bad("Unknown op.");
    await syncQueue(db, inv.id);
    const { inv: fresh } = await publish(db, inv.id); await audit(fresh, op);
    const rec = (await recRef(db, fresh).get()).data();
    return { invoice: { ...view(fresh), queuedMinor: queuedMinor(rec?.deductions ?? [], fresh.deductionIds) } };
  });

export const pmsInvoiceSync = onDocumentUpdated({ region: REGION, document: `${RECS}/{key}`, memory: "2GiB", timeoutSeconds: 300, maxInstances: 5, secrets: BUNDLE_SECRETS }, async (event) => {
  const before = event.data?.before.data(), after = event.data?.after.data();
  if (!after || JSON.stringify(before?.deductions) === JSON.stringify(after.deductions)) return;
  const db = plotDb();
  const s = await db.collection(INV).where("rootId", "==", after.rootId).limit(2000).get();
  for (const doc of s.docs) {
    const i = doc.data();
    if (i.propertyId !== after.propertyId || i.status !== "issued" || !i.deductionIds.length) continue;
    const deductedMinor = takenMinor(after.deductions ?? [], i.deductionIds);
    if (deductedMinor === i.deductedMinor) continue;
    const deductedThirdMinor = takenMinor((after.deductions ?? []).filter((x: Ded) => x.flag === "third_party"), i.deductionIds);
    await doc.ref.update({ deductedMinor, deductedThirdMinor, updatedAt: nowIso() });
    await publish(db, i.id);
  }
});
