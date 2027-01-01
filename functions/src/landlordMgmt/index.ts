// Landlord management for agencies (legacy managed customers + direct pay).
//   pmsLandlord (staff)  save | get | list | addDeduction | cancelDeduction | payout
//   save   = landlord details + Paystack payout setup + the landlord management agreement (PDF via headless Chromium, SMS with link)
//   hooks  = planLandlordSplit (called by desk/rentCharge.ts to size the split) and onLandlordRentPaid (called by handleAgentPayment)
//   jobLandlordPayouts = daily 10:00, remits collected rent to landlords in Agency Collection mode on their settlement rule
// Collections (server-only): pmsLandlords/{root}_{property}, pmsLandlordLedger/{reference}, pmsLandlordPayouts, lwNotices; links reuse leaseLinks.
import * as admin from "firebase-admin";
import axios from "axios";
import { randomInt, randomUUID } from "crypto";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { docId, partyLink, registerSignDoc, saveHtml } from "../signing/store";
import { autoSign } from "../signing/auto";
import { staffSigner } from "../signing/staff";
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import { REGION, normalizeKePhone, plotDb } from "../mychama/config";
import { JOB_QUEUE } from "../scheduler/jobOptions";
import { BUNDLE_SECRETS } from "../secretsBundle";
import { actorRef, forbidden, requireRole, resolveActor, str, type Actor } from "../pmsMultiUser/authz";
import { auditEntry } from "../pmsMultiUser/audit";
import { nowIso, refundTokens, reserveTokens, sendSms } from "../pmsMultiUser/notify";
import { HO_OFFICE_ID } from "../pmsMultiUser/types";
import { checkSafaricomPhone } from "../phone/safaricom";
import { emailHtml, isEmail, sendEmail } from "../email/brevo";
import { PAYSTACK_API_BASE, PAYSTACK_SECRET_KEY } from "../desk/paystack";
import { agreementHtml, type Brand } from "./agreementHtml";
import { BRAND_LOGOS } from "../credit/brandAssets";
import { docFileName } from "../lease/fileName";
import { commitCut, planCut, type CutPlan, type Deduction } from "./deductions";

const RECS = "pmsLandlords", LEDGER = "pmsLandlordLedger", PAYOUTS = "pmsLandlordPayouts", LINKS = "leaseLinks", NOTICES = "lwNotices";
const LINK_BASE = (process.env.LEASE_LINK_BASE || "https://pay.samuhia.co.ke/l").replace(/\/+$/, "");
const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const STAFF = ["owner", "office_admin", "manager", "agent"] as const;
const MANAGE = ["owner", "office_admin", "manager"] as const;
const RESERVATION_TTL_MS = 30 * 60_000;
const MIN_AGENCY_MINOR = 100;   // KES 1 always stays with the agency side of a direct split (Paystack needs every share > 0)
type Rec = Record<string, any>;
const hdr = () => ({ Authorization: `Bearer ${PAYSTACK_SECRET_KEY.value()}`, "Content-Type": "application/json" });
export const recKey = (rootId: string, propertyId: string | number): string => `${rootId}_${propertyId}`;
const smsCredits = (m: string): number => Math.max(1, Math.ceil(m.length / 144));
const first = (n: string): string => (String(n || "").trim().split(/\s+/)[0] || "there").slice(0, 20);
const kes = (minor: number): string => `KES ${(minor / 100).toLocaleString("en-KE", { maximumFractionDigits: 2 })}`;
const maskAcct = (n: string): string => (n.length <= 4 ? n : `${n.slice(0, 4)}***${n.slice(-3)}`);
const newCode = (): string => Array.from({ length: 7 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
const num = (v: unknown, lo: number, hi: number, d: number): number => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const today = (): string => new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);

// ---- PDF: A4, SAMUHIA footer centred on every page (Chromium, same stack as the other PDFs) ------------------------------
const FOOT_IMG = (k: "plotYangu" | "samuhia") => `<img style="height:20px;vertical-align:middle" src="data:image/png;base64,${BRAND_LOGOS[k].png}"/>`;
// Same footer as receipts: "Powered by [Plot Yangu] a Samuhia product [Samuhia]" + page x of y, every page.
const FOOTER_HTML = `<div style="width:100%;text-align:center;font-family:Arial,sans-serif;font-size:8px;color:#64748b;padding:0 16mm"><span>Powered by</span> ${FOOT_IMG("plotYangu")} <span>a Samuhia product</span> ${FOOT_IMG("samuhia")} <span>&nbsp;|&nbsp; samuhia.co.ke &nbsp;|&nbsp; Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`;
async function agreementPdf(html: string): Promise<Buffer> {
  const [{ default: puppeteer }, { default: chromium }] = await Promise.all([import("puppeteer-core"), import("@sparticuz/chromium")]);
  const browser = await puppeteer.launch({ args: [...chromium.args, "--font-render-hinting=none"], executablePath: await chromium.executablePath(), headless: true });
  try {
    const page = await browser.newPage(); await page.setContent(html, { waitUntil: "load", timeout: 30_000 });
    const pdf = await page.pdf({
      format: "A4", printBackground: true, displayHeaderFooter: true, headerTemplate: "<span></span>", preferCSSPageSize: false,
      footerTemplate: FOOTER_HTML,
      margin: { top: "16mm", bottom: "20mm", left: "16mm", right: "16mm" },
    });
    return Buffer.from(pdf);
  } finally { await browser.close(); }
}

// ---- Paystack: payout subaccount (direct pay) + transfer recipient (remittance) -------------------------------------------
function payoutSpec(p: Rec): { bank: string; type: "mobile_money" | "kepss"; acct: string; label: string } {
  const ch = String(p.channel || "mpesa").toLowerCase();
  if (ch === "mpesa") {
    const c = checkSafaricomPhone(p.accountNumber); if (!c.ok) throw new HttpsError("invalid-argument", "Landlord M-Pesa account must be a valid Safaricom number.");
    return { bank: "MPESA", type: "mobile_money", acct: c.local, label: "M-Pesa" };
  }
  if (ch === "bank") {
    const acct = String(p.accountNumber || "").replace(/\s+/g, ""), bank = String(p.bankCode || "");
    if (!/^\d{6,20}$/.test(acct) || !bank) throw new HttpsError("invalid-argument", "Bank account number and bank are required.");
    return { bank, type: "kepss", acct, label: String(p.bankName || "Bank") };
  }
  throw new HttpsError("invalid-argument", "Settlement must be M-Pesa or Bank (paybill is not supported).");
}
async function setupPayout(rec: Rec, spec: ReturnType<typeof payoutSpec>, direct: boolean): Promise<{ subaccountCode?: string; recipientCode: string }> {
  const name = String(rec.landlord.name).slice(0, 100), ph = String(rec.landlord.phone).replace(/^\+/, "");
  try {
    const r = await axios.post(`${PAYSTACK_API_BASE}/transferrecipient`, { type: spec.type, name, account_number: spec.acct, bank_code: spec.bank, currency: "KES" }, { headers: hdr(), timeout: 20_000 });
    const recipientCode = String(r.data?.data?.recipient_code ?? ""); if (!r.data?.status || !recipientCode) throw new Error(r.data?.message || "no recipient");
    let subaccountCode: string | undefined;
    if (direct) {
      const s = await axios.post(`${PAYSTACK_API_BASE}/subaccount`, { business_name: `${name} (${rec.propertyName})`.slice(0, 100), settlement_bank: spec.bank, account_number: spec.acct, percentage_charge: 0, primary_contact_name: name, primary_contact_phone: ph, metadata: { rootId: rec.rootId, propertyId: rec.propertyId, kind: "landlord" } }, { headers: hdr(), timeout: 20_000 });
      subaccountCode = String(s.data?.data?.subaccount_code ?? ""); if (!s.data?.status || !subaccountCode.startsWith("ACCT_")) throw new Error(s.data?.message || "no subaccount");
    }
    return { recipientCode, subaccountCode };
  } catch (e: any) { throw new HttpsError("failed-precondition", `Paystack could not set up the landlord account: ${String(e?.response?.data?.message || e?.message || e).slice(0, 120)}`); }
}

// ---- notifications (SMS billed to the agency's pool; Landlord Watch notice; agency numbers) -----------------------------
async function sms(db: admin.firestore.Firestore, rec: Rec, phone: string, text: string): Promise<boolean> {
  if (!phone) return false; const n = smsCredits(text);
  if (!(await reserveTokens(db, rec.rootId, rec.officeId || HO_OFFICE_ID, n))) return false;
  const ok = await sendSms(phone, text, { product: "landlord", ref: rec.key });
  if (!ok) await refundTokens(db, rec.rootId, rec.officeId || HO_OFFICE_ID, n);
  return ok;
}
const mail = (db: admin.firestore.Firestore, to: string, subject: string, text: string, attachments?: { name: string; content: Buffer }[]): Promise<boolean> =>
  sendEmail(db, { to, subject, text, html: emailHtml(subject, text.split("\n")), kind: "notice", tag: "landlord", attachments });
/** Landlord + agency numbers get SMS, landlord + agency emails get the same notice, and Landlord Watch gets a notice record. */
async function notifyAll(db: admin.firestore.Firestore, rec: Rec, landlordText: string, agencyText: string, notice: { kind: string; title: string }): Promise<void> {
  try {
    await sms(db, rec, rec.landlord.phone, landlordText);
    if (rec.landlord.email) await mail(db, rec.landlord.email, `${notice.title} - ${rec.propertyName}`, landlordText);
    for (const p of new Set<string>(rec.notifyPhones || [])) await sms(db, rec, p, agencyText);
    for (const e of new Set<string>(rec.notifyEmails || [])) await mail(db, e, `${notice.title} - ${rec.propertyName}`, agencyText);
    const prop = (await db.doc(`users/${rec.rootId}/properties/${rec.propertyId}`).get()).data();
    if (prop?.ownerId) await db.collection(NOTICES).add({ ownerId: prop.ownerId, rootId: rec.rootId, propertyId: String(rec.propertyId), kind: notice.kind, title: notice.title, body: landlordText, createdAt: nowIso() });
  } catch (e) { console.error("landlord notify", (e as Error).message); }
}
/** Agreement goes both ways: SMS with link (Kenyan numbers) + email with the PDF attached, to the landlord and to the agency. */
async function sendAgreement(db: admin.firestore.Firestore, rec: Rec, link: string, bytes: Buffer, agency: string): Promise<void> {
  const signUrl = rec.signing?.landlord ? null : await partyLink(docId("landlord", rec.key), "landlord");
  const fname = `Landlord-Management-Agreement-${String(rec.propertyName).replace(/[^A-Za-z0-9]+/g, "-").slice(0, 40)}-${rec.agreementRef}.pdf`;
  const att = [{ name: fname, content: bytes }];
  await sms(db, rec, rec.landlord.phone, `Hi ${first(rec.landlord.name)}, your management agreement with ${agency} for ${rec.propertyName} is ready: ${link} (download: ${link}?dl=1).${signUrl ? ` Sign here: ${signUrl} .` : ""} Rent and deduction alerts will come to this number and your email.`);
  if (rec.landlord.email) await mail(db, rec.landlord.email, `Your management agreement - ${rec.propertyName}`, (signUrl ? `To sign online: ${signUrl}\n\n` : "") + `Hi ${first(rec.landlord.name)},\n${agency} has prepared the management agreement for ${rec.propertyName}. It is attached, and you can also open it here:\n${link}\nYou will receive rent, deduction and payout alerts by email${rec.landlord.phone && rec.landlord.phone.startsWith("+254") ? " and SMS" : ""}.`, att);
  for (const p of rec.notifyPhones || []) await sms(db, rec, p, `Landlord agreement for ${rec.propertyName} (${rec.landlord.name}) generated: ${link}`);
  for (const e of rec.notifyEmails || []) await mail(db, e, `Landlord agreement - ${rec.propertyName}`, `Agreement for ${rec.propertyName} (${rec.landlord.name}) v${rec.version}:\n${link}`, att);
}

// ---- agreement ------------------------------------------------------------------------------------------------------------
async function buildAgreement(db: admin.firestore.Firestore, rec: Rec, a: Actor): Promise<{ link: string; code: string; bytes: Buffer; signed: boolean }> {
  const root = (await db.doc(`users/${rec.rootId}`).get()).data() ?? {};
  const internal = root.internal === true;
  const agencyName = String(root.businessName || root.companyName || root.name || "The Agency");
  const brand: Brand = internal ? { displayName: "SAMUHIA", address: root.address, phone: root.phone, email: "sales@samuhia.co.ke", accent: "#7A3E8E" }
    : { ...(rec.brand || {}), displayName: String(rec.brand?.displayName || agencyName) };
  const prop = (await db.doc(`users/${rec.rootId}/properties/${rec.propertyId}`).get()).data() ?? {};
  const html = agreementHtml({
    ref: rec.agreementRef, date: today(), brand, agency: { name: internal ? "Samuhia" : agencyName, phone: root.phone, email: root.email, address: rec.brand?.address || root.address },
    defaultLogo: `data:image/png;base64,${BRAND_LOGOS.plotYangu.png}`,
    landlord: rec.landlord, property: { id: rec.propertyId, pid: prop.ownerId, name: rec.propertyName, address: rec.propertyAddress || prop.address, units: prop.maxUnits },
    mode: rec.mode, selfPaid: rec.selfPaid === true, fixedFees: rec.fixedFees, feeSplit: rec.feeSplit, commissionPct: rec.commissionPct, startDate: rec.startDate, termMonths: rec.termMonths, noticeDays: rec.noticeDays,
    payout: { channel: rec.payout.label, accountMasked: maskAcct(rec.payout.accountNumber), accountName: rec.payout.accountName }, settlement: rec.settlement,
    deductions: (rec.deductions || []).filter((d: Deduction) => d.status === "open").map((d: Deduction) => ({ label: d.label, totalMinor: d.totalMinor })), extraTerms: rec.extraTerms,
  });
  const bytes = await agreementPdf(html);
  const path = `landlordAgreements/${rec.rootId}/${rec.propertyId}.pdf`;
  await admin.storage().bucket().file(path).save(bytes, { contentType: "application/pdf", resumable: false });
  let code: string = rec.shortCode ?? "";
  if (!code) for (let i = 0; i < 5 && !code; i++) { const c = newCode(); try { await db.doc(`${LINKS}/${c}`).create({ code: c, kind: "landlordAgreement", rootId: rec.rootId, path, clicks: 0, createdAt: nowIso() }); code = c; } catch (e: any) { if (e?.code !== 6) throw e; } }
  if (!code) throw new HttpsError("internal", "Could not allocate a link.");
  // Download name: agency + landlord agreement + property + ref (never "lease-xxxx").
  const filename = docFileName(internal ? "Samuhia" : agencyName, "Landlord-Management-Agreement", rec.propertyName, rec.agreementRef);
  await db.doc(`${LINKS}/${code}`).update({ filename, kind: "landlordAgreement", signedPath: null, signedState: null }).catch(() => undefined);
  const htmlPath = path.replace(/\.pdf$/, ".html");
  await saveHtml(htmlPath, html);   // frozen text: signatures are later filled into its markers
  await registerSignDoc({ id: docId("landlord", rec.key), kind: "landlord", refId: rec.key, rootId: rec.rootId, officeId: rec.officeId, title: `the management agreement for ${rec.propertyName}`, linkCode: code, path, htmlPath, footer: FOOTER_HTML,
    parties: { landlord: { name: rec.landlord.name, phone: rec.landlord.phone || "" }, agency: { name: agencyName, phone: "" } } });
  const ours = await autoSign(docId("landlord", rec.key), a);
  return { link: `${LINK_BASE}/${code}`, code, bytes: ours.bytes ?? bytes, signed: ours.signed };
}
const view = (r: Rec): Rec => { const { payout, ...rest } = r; return { ...rest, payout: { ...payout, accountNumber: maskAcct(payout?.accountNumber || "") }, link: r.shortCode ? `${LINK_BASE}/${r.shortCode}` : null }; };

// ---- split + payment hooks ------------------------------------------------------------------------------------------------
/** Only the internal account may have money flow through us (direct split, held funds, automatic payouts). Always read from the account itself, never from the request. */
const isInternalRoot = async (db: admin.firestore.Firestore, rootId: string): Promise<boolean> => (await db.doc(`users/${rootId}`).get()).data()?.internal === true;
/** null = not under a landlord agreement. Otherwise the tenant's share (%) of the 1.5% payment cost: 0 = the agency bears it all. */
export async function landlordDealFeeShare(db: admin.firestore.Firestore, rootId: string, propertyId: unknown): Promise<number | null> {
  try {
    if (propertyId === null || propertyId === undefined || propertyId === "") return null;
    const r = (await db.doc(`${RECS}/${recKey(rootId, String(propertyId))}`).get()).data(); if (!r || r.status !== "active") return null;
    const t = Number(r.feeSplit?.tenantPct); return Number.isFinite(t) ? Math.min(1.5, Math.max(0, t)) : 0;
  } catch { return null; }
}
export interface LandlordSplit { reservationId: string; plan: CutPlan; direct: boolean; landlordSub?: string; landlordMinor: number; agencyMinor: number; mode: string }
/** Called by initiateRentCharge. null = property not under a landlord agreement (normal flow). Never throws. */
export async function planLandlordSplit(db: admin.firestore.Firestore, rootId: string, propertyId: unknown, rentMinor: number, netPayoutMinor: number, o: { baseMinor?: number; rentSettlement?: string } = {}): Promise<LandlordSplit | null> {
  try {
    if (propertyId === null || propertyId === undefined || propertyId === "") return null;
    // Reserve what this charge will take (30 min), so two charges in flight can never plan the same deduction twice.
    if (o.rentSettlement === "agency") return null;   // the agency's own money: not part of the landlord's account
    const rootInternal = await isInternalRoot(db, rootId);
    const ref = db.doc(`${RECS}/${recKey(rootId, String(propertyId))}`), rid = randomUUID().slice(0, 12), now = Date.now();
    const out = await db.runTransaction(async (t) => {
      const r = (await t.get(ref)).data(); if (!r || r.status !== "active") return null;
      const live: Rec = Object.fromEntries(Object.entries((r.reservations ?? {}) as Rec).filter(([, v]) => now - Number(v.at) < RESERVATION_TTL_MS));
      const held: Record<string, number> = {};
      for (const v of Object.values(live)) for (const x of v.applied as { id: string; amountMinor: number }[]) held[x.id] = (held[x.id] ?? 0) + x.amountMinor;
      const eff: Deduction[] = (r.deductions ?? []).map((x: Deduction) => ({ ...x, remainingMinor: Math.max(0, x.remainingMinor - (held[x.id] ?? 0)) }));
      const plan = planCut(rentMinor, o.rentSettlement === "full" ? 0 : Number(r.commissionPct) || 0, eff, o.baseMinor ?? rentMinor);
      t.update(ref, { reservations: { ...live, [rid]: { at: now, applied: plan.applied.map((x) => ({ id: x.id, amountMinor: x.amountMinor })) } } });
      return { r, plan };
    });
    if (!out) return null; const { r, plan } = out;
    if (r.mode === "direct" && rootInternal && typeof r.subaccountCode === "string" && r.subaccountCode.startsWith("ACCT_")) {
      const landlordMinor = Math.max(0, Math.min(plan.landlordMinor, netPayoutMinor - MIN_AGENCY_MINOR));
      return { reservationId: rid, plan, direct: true, landlordSub: r.subaccountCode, landlordMinor, agencyMinor: netPayoutMinor - landlordMinor, mode: "direct" };
    }
    return { reservationId: rid, plan, direct: false, landlordMinor: plan.landlordMinor, agencyMinor: netPayoutMinor, mode: "legacy" };
  } catch (e) { console.error("planLandlordSplit failed - normal split used:", (e as Error).message); return null; }
}

/** Called once a rent payment is confirmed. Idempotent per reference. Commits deductions, writes the ledger, notifies. Never throws. */
export async function onLandlordRentPaid(db: admin.firestore.Firestore, p: { reference: string; tx: Rec; arrearsKes?: number }): Promise<void> {
  try {
    const { reference, tx } = p; const lp = tx.landlordPlan as (LandlordSplit & { propertyId: string }) | undefined; if (!lp || !tx.agentId) return;
    const key = recKey(String(tx.agentId), lp.propertyId);
    const lref = db.doc(`${LEDGER}/${reference}`);
    try { await lref.create({ reference, key, rootId: String(tx.agentId), propertyId: lp.propertyId, status: "pending", createdAt: nowIso() }); } catch (e: any) { if (e?.code === 6) return; throw e; }
    const rref = db.doc(`${RECS}/${key}`);
    const out = await db.runTransaction(async (t) => {
      const r = (await t.get(rref)).data(); if (!r) return null;
      const { deductions, takenMinor } = commitCut(r.deductions || [], lp.plan.applied);
      const rs = { ...((r.reservations ?? {}) as Rec) }; delete rs[lp.reservationId];
      t.update(rref, { deductions, reservations: rs, updatedAt: nowIso() });
      return { r, deductions, takenMinor };
    });
    if (!out) return;
    const { r, deductions, takenMinor } = out; const c = lp.plan.commissionMinor; const net = lp.plan.rentMinor - c - takenMinor;
    const left = deductions.filter((d) => d.status === "open").reduce((s, d) => s + d.remainingMinor, 0);
    await lref.set({ reference, key, rootId: r.rootId, propertyId: lp.propertyId, mode: lp.mode, rentMinor: lp.plan.rentMinor, commissionMinor: c, deductionsMinor: takenMinor, landlordMinor: net, deductionsLeftMinor: left,
      billingMonth: String(tx.billingMonth || nowIso().slice(0, 7)), applied: lp.plan.applied.map((x) => ({ id: x.id, label: x.label, flag: x.flag, amountMinor: x.amountMinor, ...(x.vatMinor ? { vatMinor: x.vatMinor } : {}) })), collectionCostMinor: Number(tx.collectionCostMinor) || 0,
      // Books balance: rent = landlord + commission + deductions; the agency's money = commission + deductions - what Paystack/platform cost.
      agencyNetMinor: c + takenMinor - (Number(tx.collectionCostMinor) || 0), balanced: lp.plan.rentMinor === net + c + takenMinor, status: lp.direct ? "settled_direct" : r.selfPaid ? "agency_held" : "owed", rentPartMinor: lp.plan.baseMinor, billsPartMinor: lp.plan.billsMinor, unit: String(tx.unitNumber || ""), createdAt: nowIso() }, { merge: true });
    const unit = String(tx.unitNumber || (await db.doc(`users/${r.rootId}/invoices/${tx.invoiceId}`).get()).data()?.unitNumber || "");
    const agency = String((await db.doc(`users/${r.rootId}`).get()).data()?.businessName || "Your agent");
    const dtxt = takenMinor ? `, deductions ${kes(takenMinor)}` : "";
    const when = r.selfPaid ? `${kes(net)} is due to you; your agent pays it to ${maskAcct(r.payout.accountNumber)} ${r.settlement.cycle ? "on the 10th/15th" : r.settlement.settleOnDay ? `by the ${r.settlement.settleOnDay}th` : `within ${r.settlement.settleWithinDays ?? 3} days`}` : lp.direct ? `${kes(net)} is settled to ${maskAcct(r.payout.accountNumber)} (about 2 business days)` : `${kes(net)} will be remitted to ${maskAcct(r.payout.accountNumber)} ${r.settlement.settleOnDay ? `by the ${r.settlement.settleOnDay}th` : `within ${r.settlement.settleWithinDays ?? 3} days`}`;
    const lt = `${agency}: rent ${kes(lp.plan.rentMinor)} received${unit ? ` for ${unit}` : ""}, ${r.propertyName}. Commission ${kes(c)}${dtxt}. Your share: ${when}.${left ? ` Deductions still to recover: ${kes(left)}.` : ""}${p.arrearsKes ? ` Unit arrears: KES ${p.arrearsKes}.` : ""}`;
    const at = `Rent ${kes(lp.plan.rentMinor)}${unit ? ` ${unit}` : ""} ${r.propertyName} (${r.landlord.name}). Comm ${kes(c)}${dtxt}. Landlord ${kes(net)} ${lp.direct ? "paid direct" : "owed"}.${left ? ` Ded bal ${kes(left)}.` : ""}`;
    await notifyAll(db, r, lt, at, { kind: "rent_paid", title: "Rent received" });
  } catch (e) { console.error("onLandlordRentPaid", p.reference, (e as Error).message); }
}

// ---- remittance (Agency Collection mode) -----------------------------------------------------------------------------------
export async function payoutOwed(db: admin.firestore.Firestore, rec: Rec, why: string): Promise<{ paidMinor: number; count: number } | null> {
  // Plot Yangu never holds an agency's money: automatic payouts exist for the internal account only (checked here, on the account itself).
  if (!(await isInternalRoot(db, rec.rootId))) throw new HttpsError("failed-precondition", "Automatic payouts are for the internal account only. Pay the landlord from your own account.");
  const snap = await db.collection(LEDGER).where("key", "==", rec.key).where("status", "==", "owed").limit(400).get();
  const total = snap.docs.reduce((s, d) => s + (Number(d.data().landlordMinor) || 0), 0);
  if (!snap.size || total < 100 || !rec.recipientCode) return null;
  const ref = `LLP_${rec.propertyId}_${Date.now()}`.slice(0, 50);
  const mark = (status: string) => { const b = db.batch(); snap.docs.forEach((d) => b.update(d.ref, { status, payoutRef: ref })); return b.commit(); };
  await mark("paying");
  try {
    const r = await axios.post(`${PAYSTACK_API_BASE}/transfer`, { source: "balance", amount: total, recipient: rec.recipientCode, reference: ref, currency: "KES", reason: `Rent remittance ${rec.propertyName}`.slice(0, 90) }, { headers: hdr(), timeout: 30_000 });
    if (!r.data?.status) throw new Error(r.data?.message || "transfer refused");
    // Not "paid" yet: Paystack confirms with transfer.success (webhook) or we reconcile in the daily job.
    await db.collection(PAYOUTS).doc(ref).set({ ref, key: rec.key, rootId: rec.rootId, propertyId: rec.propertyId, amountMinor: total, count: snap.size, why, transferCode: r.data?.data?.transfer_code ?? null, status: "pending", createdAt: nowIso() });
    if (r.data?.data?.status === "success") await applyTransferResult(db, ref, "success");
    return { paidMinor: total, count: snap.size };
  } catch (e: any) {
    await mark("owed"); throw new HttpsError("failed-precondition", `Transfer failed: ${String(e?.response?.data?.message || e?.message || e).slice(0, 120)}`);
  }
}

/** transfer.success | failed | reversed. Idempotent: only acts while the payout is still "pending". */
export async function applyTransferResult(db: admin.firestore.Firestore, ref: string, result: "success" | "failed" | "reversed"): Promise<void> {
  const pref = db.doc(`${PAYOUTS}/${ref}`);
  const p = await db.runTransaction(async (t) => { const d = (await t.get(pref)).data(); if (!d || d.status !== "pending") return null; t.update(pref, { status: result, settledAt: nowIso() }); return d; });
  if (!p) return;
  const rec = (await db.doc(`${RECS}/${p.key}`).get()).data(); if (!rec) return;
  const led = await db.collection(LEDGER).where("payoutRef", "==", ref).limit(450).get();
  const b = db.batch(); led.docs.forEach((d) => b.update(d.ref, { status: result === "success" ? "paid" : "owed" })); await b.commit();
  if (result === "success") await notifyAll(db, rec, `Rent remittance: ${kes(p.amountMinor)} sent to ${maskAcct(rec.payout.accountNumber)} for ${rec.propertyName}.`, `Remitted ${kes(p.amountMinor)} to ${rec.landlord.name} (${rec.propertyName}).`, { kind: "payout", title: "Rent remitted" });
  else {
    const t = `ALERT: remittance of ${kes(p.amountMinor)} to ${rec.landlord.name} (${rec.propertyName}) ${result}. The amount is back in "owed" and will be retried; check the Paystack balance.`;
    for (const ph of rec.notifyPhones || []) await sms(db, rec, ph, t);
    for (const e of rec.notifyEmails || []) await mail(db, e, `Remittance ${result} - ${rec.propertyName}`, t);
  }
}
export async function onLandlordTransferEvent(db: admin.firestore.Firestore, event: string, data: Rec): Promise<void> {
  try { const ref = String(data?.reference ?? ""); if (!ref.startsWith("LLP_")) return; const r = event.replace("transfer.", ""); if (r === "success" || r === "failed" || r === "reversed") await applyTransferResult(db, ref, r); }
  catch (e) { console.error("onLandlordTransferEvent", (e as Error).message); }
}
/** Daily safety net: payouts still pending after 2h are checked with Paystack; "paying" rows with no payout record (crash) go back to owed. */
async function reconcilePayouts(db: admin.firestore.Firestore): Promise<void> {
  const cutoff = new Date(Date.now() - 2 * 3600e3).toISOString();
  const pend = await db.collection(PAYOUTS).where("status", "==", "pending").limit(100).get();
  for (const d of pend.docs) {
    if (String(d.data().createdAt) > cutoff) continue;
    try { const r = await axios.get(`${PAYSTACK_API_BASE}/transfer/verify/${encodeURIComponent(d.id)}`, { headers: hdr(), timeout: 20_000 }); const st = String(r.data?.data?.status ?? ""); if (st === "success" || st === "failed" || st === "reversed") await applyTransferResult(db, d.id, st); }
    catch (e: any) { if (e?.response?.status === 404) await applyTransferResult(db, d.id, "failed"); }
  }
  const stuck = await db.collection(LEDGER).where("status", "==", "paying").limit(200).get();
  for (const d of stuck.docs) { const pr = d.data().payoutRef; if (pr && !(await db.doc(`${PAYOUTS}/${pr}`).get()).exists && String(d.data().createdAt) < cutoff) await d.ref.update({ status: "owed" }); }
}

// ---- staff API -------------------------------------------------------------------------------------------------------------
export const pmsLandlord = onCall({ region: REGION, memory: "2GiB", timeoutSeconds: 180, maxInstances: 10, cors: true, secrets: BUNDLE_SECRETS },
  async (req): Promise<Record<string, unknown>> => {
    const db = plotDb(); const a = await resolveActor(db, req.auth); requireRole(a, ...STAFF);
    const d = (req.data ?? {}) as Record<string, any>; const op = String(d.op ?? "");
    const load = async (propertyId: unknown) => {
      const key = recKey(a.rootId, str(String(propertyId ?? ""), "propertyId", 40)); const ref = db.doc(`${RECS}/${key}`); const r = (await ref.get()).data();
      if (!r) throw new HttpsError("not-found", "No landlord record for this property."); if (a.role !== "owner" && r.officeId !== a.officeId) throw forbidden();
      return { ref, r };
    };

    if (op === "caps") return { internal: await isInternalRoot(db, a.rootId) };
    if (op === "list") {
      const s = await db.collection(RECS).where("rootId", "==", a.rootId).limit(1000).get();
      return { landlords: s.docs.map((x) => x.data()).filter((r) => a.role === "owner" || r.officeId === a.officeId).map(view) };
    }
    if (op === "get") { const { r } = await load(d.propertyId); return { landlord: view(r) }; }
    if (op === "ledger") {
      // Per-payment cut for statements/P&L: rent = landlord + commission + deductions; agencyNet = commission + deductions - collection cost.
      const { r } = await load(d.propertyId); const month = /^\d{4}-\d{2}$/.test(String(d.month)) ? String(d.month) : null;
      const q = await db.collection(LEDGER).where("key", "==", r.key).limit(1500).get();
      const rows = q.docs.map((x) => x.data()).filter((x) => !month || x.billingMonth === month);
      const sum = (f: string) => rows.reduce((t, x) => t + (Number(x[f]) || 0), 0);
      return { rows: rows.map((x) => ({ reference: x.reference, billingMonth: x.billingMonth, unit: x.unit, status: x.status, rentMinor: x.rentMinor, rentPartMinor: x.rentPartMinor, billsPartMinor: x.billsPartMinor, commissionMinor: x.commissionMinor, deductionsMinor: x.deductionsMinor, applied: x.applied ?? [], landlordMinor: x.landlordMinor, collectionCostMinor: x.collectionCostMinor, agencyNetMinor: x.agencyNetMinor, createdAt: x.createdAt })),
        totals: { rentMinor: sum("rentMinor"), commissionMinor: sum("commissionMinor"), deductionsMinor: sum("deductionsMinor"), landlordMinor: sum("landlordMinor"), collectionCostMinor: sum("collectionCostMinor"), agencyNetMinor: sum("agencyNetMinor") },
        openDeductions: (r.deductions || []).filter((z: Deduction) => z.status === "open") };
    }

    requireRole(a, ...MANAGE);
    if (op === "save") {
      const root = (await db.doc(`users/${a.rootId}`).get()).data() ?? {};
      if (root.accountType !== "agency") throw new HttpsError("failed-precondition", "Landlord agreements are for agency accounts.");
      const x = (d.landlord ?? {}) as Rec; const propertyId = str(String(d.propertyId ?? ""), "propertyId", 40);
      const prop = (await db.doc(`users/${a.rootId}/properties/${propertyId}`).get()).data() ?? {};
      const officeId = String(d.officeId || prop.officeId || HO_OFFICE_ID); if (a.role !== "owner" && a.officeId !== officeId) throw forbidden();
      const email = String(x.email ?? "").trim().toLowerCase();
      if (!isEmail(email)) throw new HttpsError("invalid-argument", "Landlord email is required: agreements, receipts and Landlord Watch codes are sent there.");
      const rawPhone = String(x.phone ?? "").replace(/[\s-]/g, ""), kp = rawPhone ? checkSafaricomPhone(rawPhone) : null;
      if (rawPhone && !kp?.ok && !/^\+\d{8,15}$/.test(rawPhone)) throw new HttpsError("invalid-argument", "Phone must be Safaricom (07...) or international (+1...), or left blank.");
      const phoneVal = kp?.ok ? kp.e164 : rawPhone;
      const key = recKey(a.rootId, propertyId); const ref = db.doc(`${RECS}/${key}`); const old = (await ref.get()).data();
      // Editing: a blank account number keeps the payout already set up (the client only ever sees it masked).
      const payIn: Rec = x.payout?.accountNumber ? x.payout : old?.payout ? { channel: old.payout.channel, accountNumber: old.payout.accountNumber, bankCode: old.payout.bankCode, bankName: old.payout.bankName, accountName: old.payout.accountName } : (x.payout ?? {});
      const fixedFees = (Array.isArray(d.fixedFees) ? d.fixedFees : []).slice(0, 12).map((f: Rec) => ({ name: String(f?.name ?? "").slice(0, 60), amount: Math.max(0, Math.round(Number(f?.amount) || 0)), payer: f?.payer === "landlord" ? "landlord" : "tenant", shortfall: f?.shortfall === "tenant" ? "tenant" : "landlord" })).filter((f: Rec) => f.name && f.amount > 0);
      const spec = payoutSpec(payIn); const internal = root.internal === true;
      // Direct split and held-funds payouts need money to flow through us: internal only. Every other agency collects into its OWN account and pays its landlord itself.
      const mode = internal && d.mode !== "legacy" ? "direct" : "legacy";
      const fp = `${spec.bank}|${spec.acct}|${mode}|${String(x.name)}`;
      const keep = old && old.payoutFp === fp && old.recipientCode && (mode !== "direct" || old.subaccountCode);
      const draft: Rec = { key, rootId: a.rootId, propertyId, officeId, propertyName: String(d.propertyName || prop.name || "Property").slice(0, 120), propertyAddress: String(d.propertyAddress || prop.address || "").slice(0, 300), landlord: { name: str(String(x.name ?? ""), "landlord name", 120), phone: phoneVal, email, idNo: String(x.idNo ?? "").slice(0, 30), kraPin: String(x.kraPin ?? "").slice(0, 20), address: String(x.address ?? "").slice(0, 200) } };
      const pay = !internal ? {} : keep ? { recipientCode: old!.recipientCode, subaccountCode: old!.subaccountCode } : await setupPayout(draft, spec, mode === "direct");
      const at = nowIso(); const deductions: Deduction[] = old?.deductions ?? [];
      const rec: Rec = {
        ...draft, status: "active", mode, internal, fixedFees, selfPaid: !internal, feeSplit: ((t) => ({ tenantPct: t, agencyPct: Math.round((1.5 - t) * 100) / 100 }))(Math.round(num(d.feeSplit?.tenantPct, 0, 1.5, 0) * 100) / 100), commissionPct: num(d.commissionPct ?? prop.agentCommissionRate, 0, 50, 10),
        startDate: /^\d{4}-\d{2}-\d{2}$/.test(String(d.startDate)) ? String(d.startDate) : today(), termMonths: num(d.termMonths, 1, 120, 12), noticeDays: num(d.noticeDays, 7, 180, 60),
        settlement: { collectByDay: num(d.settlement?.collectByDay, 1, 28, 5), ...(mode === "legacy" && (d.settlement?.cycle || (!d.settlement?.settleOnDay && d.settlement?.settleWithinDays === undefined)) ? { cycle: { firstDay: 10, finalDay: 15 } } : d.settlement?.settleOnDay ? { settleOnDay: num(d.settlement.settleOnDay, 1, 28, 10) } : { settleWithinDays: num(d.settlement?.settleWithinDays, 0, 30, 3) }) },
        payout: { channel: String(payIn.channel || "mpesa"), label: spec.label, accountNumber: spec.acct, bankCode: spec.bank, bankName: payIn.bankName ?? null, accountName: String(payIn.accountName || x.name).slice(0, 100) },
        payoutFp: fp, ...pay, extraTerms: String(d.extraTerms ?? "").slice(0, 1500), brand: d.brand && typeof d.brand === "object" ? { displayName: String(d.brand.displayName || "").slice(0, 80), address: String(d.brand.address || "").slice(0, 200), phone: String(d.brand.phone || "").slice(0, 30), email: String(d.brand.email || "").slice(0, 80), accent: String(d.brand.accent || "").slice(0, 7), logo: String(d.brand.logo || "").length < 300_000 ? String(d.brand.logo || "") : "" } : old?.brand ?? null,
        notifyPhones: [...new Set<string>([...(Array.isArray(d.notifyPhones) ? d.notifyPhones : []).map((p: string) => { const c = checkSafaricomPhone(p); return c.ok ? c.e164 : ""; }), ...(root.phone && checkSafaricomPhone(root.phone).ok ? [(checkSafaricomPhone(root.phone) as any).e164] : [])].filter(Boolean))],
        notifyEmails: [...new Set<string>([...(Array.isArray(d.notifyEmails) ? d.notifyEmails : []).map((e: string) => String(e).trim().toLowerCase()), ...(typeof root.email === "string" ? [root.email.trim().toLowerCase()] : [])].filter(isEmail))],
        reservations: old?.reservations ?? {},
        deductions: [...deductions, ...(Array.isArray(d.deductions) ? d.deductions : []).slice(0, 20).map((z: Rec, i: number): Deduction => { const m = Math.round(num(z.amount, 1, 1e8, 0) * 100); return { id: `d${Date.now().toString(36)}${i}`, label: str(String(z.label ?? "Deduction"), "label", 100), flag: z.flag === "agency_fee" ? "agency_fee" : "third_party", totalMinor: m, remainingMinor: m, createdAt: at, status: "open" }; }).filter((z: Deduction) => z.totalMinor > 0)],
        version: (old?.version ?? 0) + 1, agreementRef: old?.agreementRef ?? `LMA-${propertyId}-${at.slice(2, 10).replace(/-/g, "")}`, shortCode: old?.shortCode ?? null, createdBy: old?.createdBy ?? actorRef(a), createdAt: old?.createdAt ?? at, updatedAt: at,
      };
      const { link, code, bytes, signed } = await buildAgreement(db, rec, a); rec.shortCode = code; rec.agreementIssuedAt = at;
      rec.signing = signed ? { agency: at } : {};
      await ref.set(rec);
      const au = auditEntry(db, a.rootId, { actor: actorRef(a), officeId, action: "landlord.save", entity: { kind: "landlord", id: key } as any, summary: `Landlord agreement v${rec.version} for ${rec.propertyName}` } as any); await db.batch().set(au.ref, au.data).commit();
      const agency = String(root.businessName || root.name || "Your agent");
      await sendAgreement(db, rec, link, bytes, agency);
      // Keep the landlord details on the property too, so statements/transcripts can print them.
      await db.doc(`users/${a.rootId}/properties/${propertyId}`).update({ landlordName: rec.landlord.name, landlordEmail: rec.landlord.email, landlordPhone: rec.landlord.phone, landlordIdNo: rec.landlord.idNo, landlordKraPin: rec.landlord.kraPin, landlordAddress: rec.landlord.address }).catch(() => undefined);
      return { landlord: view(rec), link, smsSent: true, emailSent: true };
    }
    if (op === "signLink") {
      const { r } = await load(d.propertyId);
      const url = await partyLink(docId("landlord", r.key), "agency", await staffSigner(db, a, req.auth!.token as Record<string, unknown>));
      if (!url) throw new HttpsError("failed-precondition", "Regenerate the agreement first to enable signing.");
      return { url };
    }
    if (op === "resend") {
      const { r } = await load(d.propertyId); const root = (await db.doc(`users/${a.rootId}`).get()).data() ?? {};
      const signed = (await db.doc(`signDocs/${docId("landlord", r.key)}`).get()).data()?.signedPath;
      const [bytes] = await admin.storage().bucket().file(String(signed || `landlordAgreements/${r.rootId}/${r.propertyId}.pdf`)).download();
      await sendAgreement(db, r, `${LINK_BASE}/${r.shortCode}`, bytes, root.internal === true ? "Samuhia" : String(root.businessName || root.name || "Your agent")); return { ok: true };
    }
    if (op === "addDeduction" || op === "cancelDeduction") {
      const { ref, r } = await load(d.propertyId); const at = nowIso();
      if (op === "addDeduction") {
        const m = Math.round(num(d.amount, 1, 1e8, 0) * 100); if (m <= 0) throw new HttpsError("invalid-argument", "Amount required.");
        const label = str(String(d.label ?? ""), "label", 100); const item: Deduction = { id: `d${Date.now().toString(36)}`, label, flag: d.flag === "agency_fee" ? "agency_fee" : "third_party", totalMinor: m, remainingMinor: m, createdAt: at, status: "open" };
        await ref.update({ deductions: [...(r.deductions || []), item], updatedAt: at });
        await notifyAll(db, r, `${r.propertyName}: a deduction of ${kes(m)} for "${label}" will be taken from your upcoming rent payments (in instalments if a payment is too small).`, `Deduction added: ${kes(m)} "${label}" for ${r.propertyName}.`, { kind: "deduction_added", title: "Upcoming deduction" });
        return { id: item.id };
      }
      await ref.update({ deductions: (r.deductions || []).map((z: Deduction) => (z.id === d.id && z.status === "open" ? { ...z, status: "cancelled" } : z)), updatedAt: at }); return { ok: true };
    }
    if (op === "balance" || op === "remit") {
      const { r } = await load(d.propertyId);
      const s = await db.collection(LEDGER).where("key", "==", r.key).limit(2000).get();
      const sum = (st: string) => s.docs.filter((x) => x.data().status === st).reduce((t, x) => t + (Number(x.data().landlordMinor) || 0), 0);
      if (op === "balance") return { heldMinor: sum("agency_held"), paidMinor: sum("paid") };
      requireRole(a, ...MANAGE);
      const ref = str(String(d.ref ?? ""), "payment reference", 60), id = `MAN_${r.key}_${Date.now()}`;
      const amount = await db.runTransaction(async (t) => {
        const q = await t.get(db.collection(LEDGER).where("key", "==", r.key).where("status", "==", "agency_held").limit(400));
        const total = q.docs.reduce((n, x) => n + (Number(x.data().landlordMinor) || 0), 0);
        // The amount the person saw: rent that arrived since then must not be marked paid with it.
        if (!total || total !== Number(d.amountMinor)) throw new HttpsError("failed-precondition", "The balance changed. Reload and try again.");
        q.docs.forEach((x) => t.update(x.ref, { status: "paid", payoutRef: id }));
        t.set(db.collection(PAYOUTS).doc(id), { ref: id, externalRef: ref, key: r.key, rootId: a.rootId, propertyId: r.propertyId, amountMinor: total, count: q.size, why: "manual", status: "success", by: a.uid, createdAt: nowIso() });
        return total;
      });
      return { paidMinor: amount };
    }
    if (op === "payout") { const { r } = await load(d.propertyId); if (r.mode !== "legacy") throw new HttpsError("failed-precondition", "Direct-pay properties settle automatically."); return { result: await payoutOwed(db, r, "manual") ?? { paidMinor: 0, count: 0 } }; }
    if (op === "owed") { const { r } = await load(d.propertyId); const s = await db.collection(LEDGER).where("key", "==", r.key).where("status", "==", "owed").limit(400).get(); return { owedMinor: s.docs.reduce((t, x) => t + (Number(x.data().landlordMinor) || 0), 0), count: s.size }; }
    throw new HttpsError("invalid-argument", "Unknown op.");
  });

// ---- daily remittance job ---------------------------------------------------------------------------------------------------
/** True when any tenant of the property has an unpaid invoice for this or an earlier month. */
async function hasArrears(db: admin.firestore.Firestore, rootId: string, propertyId: string, ym: string): Promise<boolean> {
  const ids: unknown[] = /^\d+$/.test(propertyId) ? [Number(propertyId), propertyId] : [propertyId];
  for (const pid of ids) {
    const s = await db.collection(`users/${rootId}/invoices`).where("propertyId", "==", pid).limit(2000).get();
    if (s.docs.some((d) => { const i = d.data(); return i.deleted !== true && /^\d{4}-\d{2}$/.test(String(i.billingMonth)) && String(i.billingMonth) <= ym && (Number(i.totalAmount) || 0) - (Number(i.amountPaid) || 0) > 0.5; })) return true;
  }
  return false;
}
/**
 * Agency Collection mode, default cycle: the 10th, if no tenant of the property is in arrears, remit everything owed; otherwise on the
 * 15th remit whatever has been collected (already net of commission and deductions). A missed day is caught up on the next run.
 * Older rules (settle on day X / within X days) still work for existing agreements.
 */
export async function runLandlordPayouts(db: admin.firestore.Firestore, deadlineMs = Infinity): Promise<{ checked: number; paid: number }> {
  await reconcilePayouts(db).catch((e) => console.error("reconcilePayouts", (e as Error).message));
  const day = Number(today().slice(8)), ym = today().slice(0, 7); let checked = 0, paid = 0;
  const snap = await db.collection(RECS).where("status", "==", "active").where("mode", "==", "legacy").limit(1000).get();
  for (const s of snap.docs) {
    if (Date.now() > deadlineMs) break; const r = s.data(); if (r.internal !== true) continue; checked++;
    try {
      const st = r.settlement ?? {};
      if (st.cycle) {
        const done = r.cycles?.[ym] ?? {}; const first = Number(st.cycle.firstDay) || 10, fin = Number(st.cycle.finalDay) || 15;
        if (day >= fin && !done.final) { await payoutOwed(db, r, "cycle-final").then((x) => { if (x) paid++; }); await s.ref.update({ [`cycles.${ym}.final`]: true }); }
        else if (day >= first && day < fin && !done.first && !(await hasArrears(db, r.rootId, String(r.propertyId), ym))) { await payoutOwed(db, r, "cycle-first").then((x) => { if (x) paid++; }); await s.ref.update({ [`cycles.${ym}.first`]: true }); }
        continue;
      }
      let due = st.settleOnDay ? st.settleOnDay === day : false;
      if (!st.settleOnDay) {
        const oldest = await db.collection(LEDGER).where("key", "==", r.key).where("status", "==", "owed").limit(1).get(); const at = oldest.docs[0]?.data().createdAt;
        due = !!at && Date.now() - Date.parse(at) >= (Number(st.settleWithinDays) || 0) * 864e5;
      }
      if (due && (await payoutOwed(db, r, "scheduled"))) paid++;
    } catch (e) { console.error("landlord payout", r.key, (e as Error).message); }
  }
  return { checked, paid };
}
export const jobLandlordPayouts = onTaskDispatched({ ...JOB_QUEUE, timeoutSeconds: 540, memory: "512MiB", secrets: BUNDLE_SECRETS },
  async () => { console.log("jobLandlordPayouts", await runLandlordPayouts(plotDb(), Date.now() + 480_000)); });
void normalizeKePhone;
