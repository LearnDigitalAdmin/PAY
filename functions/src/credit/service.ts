// Credit screening flows. Two doors onto the same ledger:
//   LANDLORD  (signed-in PMS member with screening rights, any plan): lookup (free) -> start -> pay KES 100 -> report
//   TENANT    (public, no sign-in, no Desk needed):      start (OTP to the phone the landlord holds) -> verify -> pay KES 200 -> report
// The server decides every price and threshold; the client only displays them.
import * as admin from "firebase-admin";
import * as crypto from "crypto";
import { HttpsError } from "firebase-functions/v2/https";
import { maskPhone } from "../mychama/config";
import { sendHpSmsChecked } from "../mychama/sms";
import { checkSafaricomPhone } from "../phone/safaricom";
import { defaultOtpDeps, sendOtp, verifyOtp, type OtpDeps } from "../landlordWatch/otp";
import { toHttpsError } from "../landlordWatch/errors";
import { paystackPort } from "../landlordWatch/payments";
import type { PaystackPort } from "../landlordWatch/service";
import { resolveActor, requireRole } from "../pmsMultiUser/authz";
import { computeCredit, type CreditResult, type Obligation } from "./engine";
import { LOOKUPS_PER_HOUR, MAX_MANUAL_ROWS, MIN_HEALTH_SCREENING, MIN_HEALTH_TENANT, NUDGE_AFTER_MS, ORDER_TTL_MS, PAY_RETRY_MS, PRICE_SCREENING_KES, PRICE_TENANT_REPORT_KES, PUBLIC_STARTS_PER_HOUR_PER_IP, SCREEN_ROLES, SIGNED_URL_TTL_MS, STARTS_PER_DAY_PER_ID, TENANT_REUSE_MS, UNPAID_ORDER_TTL_MS, VERIFY_EVERY_MS } from "./constants";
import { settleCreditPayment, failCreditPayment, ordersCol } from "./payments";
import { maskName } from "./reportCore";
import { liveHealth, loadObligations, subjectKeyOf, type ProfileDoc } from "./store";

type Db = admin.firestore.Firestore;
export type Kind = "screening" | "tenant";
export type State = "otp_sent" | "payment_required" | "payment_pending" | "paid" | "generating" | "ready" | "failed";
export interface ManualRow { month: string; dueDate?: string; billed: number; paid: number; paidDate?: string }
export interface Deps { db: Db; now: () => number; otp: OtpDeps; paystack: PaystackPort }
export const defaultDeps = (): Deps => ({ db: admin.firestore(), now: Date.now, otp: defaultOtpDeps(sendHpSmsChecked), paystack: paystackPort });

const bad = (m: string) => new HttpsError("invalid-argument", m);
const rid = () => crypto.randomBytes(8).toString("hex");
const ORDER_ID = /^[a-f0-9]{16}$/;
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 24);

/** Fixed-window counter in Firestore. */
async function hit(db: Db, key: string, limit: number, windowMs: number, now: number, what: string): Promise<void> {
  const ref = db.collection("creditRate").doc(sha(key));
  const ok = await db.runTransaction(async (tx) => {
    const d = (await tx.get(ref)).data(); const fresh = !d || now - Number(d.windowStart) > windowMs;
    const count = fresh ? 0 : Number(d!.count);
    if (count >= limit) return false;
    tx.set(ref, { windowStart: fresh ? now : d!.windowStart, count: count + 1, expireAt: new Date(now + windowMs * 2) });
    return true;
  });
  if (!ok) throw new HttpsError("resource-exhausted", `Too many ${what}. Please try again later.`);
}

// ---------------------------------------------------------------- manual (landlord-typed) history
const DATE = /^\d{4}-\d{2}-\d{2}$/, MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const dateMs = (d: string) => Date.parse(`${d}T12:00:00+03:00`);
export function sanitizeManual(raw: unknown, now: number): ManualRow[] {
  if (raw === undefined || raw === null || (Array.isArray(raw) && raw.length === 0)) return [];
  if (!Array.isArray(raw)) throw bad("Manual history must be a list of months.");
  if (raw.length > MAX_MANUAL_ROWS) throw bad(`At most ${MAX_MANUAL_ROWS} months can be added by hand.`);
  const today = new Date(now + 3 * 3_600_000).toISOString().slice(0, 10), seen = new Set<string>();
  return raw.map((x, i) => {
    const r = (x ?? {}) as Record<string, unknown>, n = i + 1;
    const month = String(r.month ?? ""), billed = Math.round(Number(r.billed) * 100) / 100, paid = Math.round(Number(r.paid ?? 0) * 100) / 100;
    if (!MONTH.test(month) || month < "2016-01" || month > today.slice(0, 7)) throw bad(`Row ${n}: choose a valid month that has started.`);
    if (seen.has(month)) throw bad(`Row ${n}: ${month} is listed twice.`); seen.add(month);
    if (!(billed > 0 && billed <= 10_000_000)) throw bad(`Row ${n}: enter the amount billed.`);
    if (!(paid >= 0 && paid <= billed)) throw bad(`Row ${n}: the amount paid cannot be more than the amount billed.`);
    const dueDate = r.dueDate ? String(r.dueDate) : `${month}-05`;
    if (!DATE.test(dueDate) || !Number.isFinite(dateMs(dueDate))) throw bad(`Row ${n}: the due date is not valid.`);
    let paidDate: string | undefined;
    if (paid > 0) {
      paidDate = String(r.paidDate ?? "");
      if (!DATE.test(paidDate) || !Number.isFinite(dateMs(paidDate)) || paidDate > today) throw bad(`Row ${n}: enter the date the rent was paid (not in the future).`);
    }
    return { month, dueDate, billed, paid, ...(paidDate ? { paidDate } : {}) };
  });
}
const manualObligations = (rows: ManualRow[]): Obligation[] =>
  rows.map((r) => ({ id: `manual:${r.month}`, month: r.month, dueAt: dateMs(r.dueDate || `${r.month}-05`), billed: r.billed, pays: r.paid > 0 && r.paidDate ? [{ at: dateMs(r.paidDate), amount: r.paid }] : [], verified: false }));

// ---------------------------------------------------------------- views
interface Order {
  orderId: string; kind: Kind; state: State; subjectKey: string; idLast: string; priceKes: number; createdAt: number; expiresAt: number;
  rootId?: string; payerUid?: string; manual?: ManualRow[]; phoneKey?: string; phoneMasked?: string; reference?: string; payStartedAt?: number; paidReference?: string;
  error?: { code: string; message: string } | null; ttlAt?: admin.firestore.Timestamp | Date; paidAt?: number; retryAt?: number; lastVerifyAt?: number; reportCode?: string; pdfPath?: string; summary?: Record<string, unknown>; detail?: Record<string, unknown>; genStartedAt?: number;
}
async function signedUrl(path: string): Promise<string> {
  const [url] = await admin.storage().bucket().file(path).getSignedUrl({ version: "v4", action: "read", expires: Date.now() + SIGNED_URL_TTL_MS, responseDisposition: "attachment" });
  return url;
}
async function view(o: Order, message?: string) {
  return {
    orderId: o.orderId, kind: o.kind, state: o.state, priceKes: o.priceKes, idLast: o.idLast, phoneMasked: o.phoneMasked ?? null, error: o.error ?? null, message: message ?? null,
    ...(o.state === "ready" && o.pdfPath ? { code: o.reportCode, summary: o.summary, detail: o.detail, url: await signedUrl(o.pdfPath), urlExpiresInSec: SIGNED_URL_TTL_MS / 1000 } : {}),
  };
}
async function loadOrder(d: Deps, id: unknown, kind: Kind): Promise<Order> {
  const orderId = String(id ?? "");
  if (!ORDER_ID.test(orderId)) throw bad("That request was not found.");
  const o = (await ordersCol(d.db).doc(orderId).get()).data() as Order | undefined;
  if (!o || o.kind !== kind) throw new HttpsError("not-found", "That request was not found.");
  if (d.now() > o.expiresAt && o.state !== "ready" && o.state !== "paid" && o.state !== "generating" && o.state !== "payment_pending") throw new HttpsError("deadline-exceeded", "This request has expired. Please start again.");
  return o;
}
const save = (d: Deps, o: Order) => ordersCol(d.db).doc(o.orderId).set(Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)));

// ---------------------------------------------------------------- shared: pay + status + generate
async function chargeOrder(d: Deps, o: Order, phoneRaw: unknown): Promise<Order> {
  const now = d.now();
  const retriable = o.state === "payment_required" || (o.state === "payment_pending" && now - (o.payStartedAt ?? 0) > PAY_RETRY_MS);
  if (!retriable) { if (o.state === "payment_pending") return o; throw new HttpsError("failed-precondition", "This request is not waiting for payment."); }
  const phone = checkSafaricomPhone(phoneRaw);
  if (!phone.ok) throw bad(phone.message);
  const reference = `${o.kind === "screening" ? "CSP" : "CTP"}_${o.orderId}_${now.toString(36)}`;
  try {
    await d.paystack.charge({
      email: `credit-${o.orderId}@samuhia.co.ke`, amount: o.priceKes * 100, currency: "KES", mobile_money: { phone: phone.e164, provider: "mpesa" }, reference,
      metadata: { chargeType: o.kind === "screening" ? "credit_screening" : "credit_tenant_report", orderId: o.orderId, amountKes: o.priceKes },
    });
  } catch (e) { console.error("Credit charge failed:", (e as Error).message); throw new HttpsError("unavailable", "We could not start the M-Pesa payment. Please try again."); }
  const next: Order = { ...o, state: "payment_pending", reference, payStartedAt: now, error: null };
  await save(d, next);
  return next;
}

/**
 * What a status poll does: re-check Paystack when the webhook is late (at most every VERIFY_EVERY_MS), and nudge the generator if a paid
 * order has sat too long. It never renders anything itself, so polling stays on a small instance.
 */
async function refresh(d: Deps, id: string): Promise<Order> {
  const ref = ordersCol(d.db).doc(id), now = d.now();
  let o = (await ref.get()).data() as Order;
  if (o.state === "payment_pending" && o.reference && now - (o.lastVerifyAt ?? 0) > VERIFY_EVERY_MS) {
    await ref.update({ lastVerifyAt: now });
    const v = await d.paystack.verify(o.reference).catch(() => null);
    if (v?.status === "success") await settleCreditPayment(d.db, o.reference, v.data, { orderId: o.orderId });
    else if (v?.status === "failed") await failCreditPayment(d.db, o.reference, (v.data as { gateway_response?: unknown }).gateway_response);
    o = (await ref.get()).data() as Order;
  }
  if (o.state === "paid" && now - (o.paidAt ?? now) > NUDGE_AFTER_MS && now - (o.retryAt ?? 0) > NUDGE_AFTER_MS) { await ref.update({ retryAt: now }); o = { ...o, retryAt: now }; }
  else if (o.state === "generating" && now - (o.genStartedAt ?? now) > 4 * 60_000) { await ref.update({ state: "paid", genStartedAt: 0, retryAt: now }); o = { ...o, state: "paid", retryAt: now }; }
  return o;
}

/** The tenant gets the compiled picture. A landlord gets the underlying screening data only: no score, grade, risk, outcome or score components. */
const compact = (r: CreditResult, kind: Kind) => ({
  metrics: r.metrics, reasons: r.reasons, basis: r.basis, ...(kind === "tenant" ? { components: r.components, capped: r.capped, score100: r.score100 } : {}),
  rows: r.rows.filter((x) => x.status !== "pending").slice(-24).map((x) => ({ month: x.month, due: x.due, billed: x.billed, paid: x.paid, settled: x.settled, status: x.status, dpd: x.dpd, daysEarly: x.daysEarly, verified: x.verified })),
});

/** Idempotent: claims the order (paid -> generating), derives the score as at NOW, issues the signed PDF, marks it ready. */
export async function generateForOrder(db: Db, orderId: string, nowMs: number): Promise<void> {
  const ref = ordersCol(db).doc(orderId);
  const claimed = await db.runTransaction(async (tx) => {
    const o = (await tx.get(ref)).data() as Order | undefined;
    if (!o) return null;
    if (o.state === "paid" || (o.state === "generating" && nowMs - (o.genStartedAt ?? 0) > 4 * 60_000)) { tx.update(ref, { state: "generating", genStartedAt: nowMs }); return o; }
    return null;
  });
  if (!claimed) return;
  const o = claimed;
  try {
    const profileSnap = await db.collection("creditProfiles").doc(o.subjectKey).get();
    const profile = profileSnap.data() as ProfileDoc | undefined;
    if (!profile) throw new Error("profile_gone");
    const { list } = await loadObligations(db, o.subjectKey);
    const platformMonths = new Set(list.map((x) => x.month));
    const manual = manualObligations((o.manual ?? []).filter((r) => !platformMonths.has(r.month)));
    const result = computeCredit([...list, ...manual], nowMs);
    if (result.score === null) throw new Error("no_score");
    const health = await liveHealth(db, profile, nowMs);
    const idProbe = `${"X".repeat(Math.max(0, 5 - o.idLast.length))}${o.idLast}`;
    const { issueReport } = await import("./report.js");   // loaded only where a PDF is made: keeps Chromium, QR and logos out of every other instance
    const issued = await issueReport(db, { type: o.kind, orderId, subjectKey: o.subjectKey, id: idProbe, name: profile.contact?.name || "Tenant", result, health, lastActivityAt: profile.lastActivityAt, nowMs });
    const base = { health: health.score, healthBand: health.band, months: result.months, validUntil: issued.facts.validUntil, nameMasked: maskName(profile.contact?.name || "Tenant"), asOf: issued.facts.asOf };
    const summary = o.kind === "tenant" ? { score: result.score, grade: result.grade, risk: result.risk, ...base } : base;
    await ref.update({ state: "ready", reportCode: issued.code, pdfPath: issued.pdfPath, summary, detail: compact(result, o.kind), readyAt: nowMs, error: null });
  } catch (e) {
    const msg = (e as Error).message;
    console.error(`Credit report ${orderId} failed:`, msg);
    const gone = msg === "profile_gone" || msg === "no_score";
    await ref.update({ state: gone ? "failed" : "paid", genStartedAt: 0, error: gone ? { code: "DATA_UNAVAILABLE", message: "The record is no longer available. You will be refunded; no action is needed." } : { code: "GENERATION_FAILED", message: "Your payment was received. The report is being prepared; check again in a minute." } });
    if (gone) await db.collection("creditRefundsDue").doc(`order_${orderId}`).set({ orderId, kind: o.kind, amountKes: o.priceKes, reason: msg, reference: o.paidReference ?? null, createdAt: admin.firestore.FieldValue.serverTimestamp(), status: "open" });
  }
}

// ---------------------------------------------------------------- LANDLORD
async function landlordActor(d: Deps, auth: Parameters<typeof resolveActor>[1]) {
  const a = await resolveActor(d.db, auth);
  requireRole(a, ...SCREEN_ROLES);
  return a;
}
async function profileFor(d: Deps, idNumber: unknown): Promise<{ s: { id: string; key: string }; p: ProfileDoc | null }> {
  const s = subjectKeyOf(idNumber);
  if (!s) throw bad("Enter the tenant's ID number (5 to 15 letters or digits).");
  const snap = await d.db.collection("creditProfiles").doc(s.key).get();
  return { s, p: snap.exists ? (snap.data() as ProfileDoc) : null };
}

export async function csLookup(d: Deps, auth: Parameters<typeof resolveActor>[1], data: { idNumber?: unknown }) {
  const a = await landlordActor(d, auth);
  await hit(d.db, `lookup:${a.rootId}`, LOOKUPS_PER_HOUR, 3_600_000, d.now(), "lookups");
  const { s, p } = await profileFor(d, data.idNumber);
  if (!p) return { found: false, eligible: false, priceKes: 0, minHealth: MIN_HEALTH_SCREENING, message: "We hold no rent payment history for this ID. You can still screen from what you know by entering the tenant's history by hand; that is indicative only and is not charged." };
  const h = await liveHealth(d.db, p, d.now());
  const eligible = h.score >= MIN_HEALTH_SCREENING;
  return {
    found: true, eligible, idLast: s.id.slice(-3), nameMasked: maskName(p.contact?.name || "Tenant"), priceKes: PRICE_SCREENING_KES, minHealth: MIN_HEALTH_SCREENING,
    health: { score: h.score, band: h.band, freshnessPts: h.freshnessPts, historyPts: h.historyPts, ageDays: h.ageDays, months: h.months },
    message: eligible ? `History found. A screening costs KES ${PRICE_SCREENING_KES}.` : "There is a record, but it is too thin or too old to score reliably yet, so it cannot be sold as a screening.",
  };
}

export async function csStart(d: Deps, auth: Parameters<typeof resolveActor>[1], data: { idNumber?: unknown; manual?: unknown }) {
  const a = await landlordActor(d, auth);
  await hit(d.db, `lookup:${a.rootId}`, LOOKUPS_PER_HOUR, 3_600_000, d.now(), "lookups");
  const { s, p } = await profileFor(d, data.idNumber);
  if (!p) throw new HttpsError("not-found", "We hold no rent payment history for this ID.");
  const h = await liveHealth(d.db, p, d.now());
  if (h.score < MIN_HEALTH_SCREENING) throw new HttpsError("failed-precondition", "The record is too thin or too old to screen reliably yet.");
  const manual = sanitizeManual(data.manual, d.now());
  const now = d.now();
  const o: Order = { orderId: rid(), kind: "screening", state: "payment_required", subjectKey: s.key, idLast: s.id.slice(-3), priceKes: PRICE_SCREENING_KES, createdAt: now, expiresAt: now + ORDER_TTL_MS, rootId: a.rootId, payerUid: a.uid, manual, ttlAt: new Date(now + UNPAID_ORDER_TTL_MS) };
  await save(d, o);
  return view(o);
}
async function ownedOrder(d: Deps, a: { rootId: string }, id: unknown): Promise<Order> {
  const o = await loadOrder(d, id, "screening");
  if (o.rootId !== a.rootId) throw new HttpsError("not-found", "That request was not found.");
  return o;
}
export async function csPay(d: Deps, auth: Parameters<typeof resolveActor>[1], data: { orderId?: unknown; phone?: unknown }) {
  const a = await landlordActor(d, auth);
  const o = await chargeOrder(d, await ownedOrder(d, a, data.orderId), data.phone);
  return view(o, "Check your phone for the M-Pesa prompt.");
}
export async function csStatus(d: Deps, auth: Parameters<typeof resolveActor>[1], data: { orderId?: unknown }) {
  const a = await landlordActor(d, auth);
  const o0 = await ownedOrder(d, a, data.orderId);
  return view(await refresh(d, o0.orderId));
}
export async function csList(d: Deps, auth: Parameters<typeof resolveActor>[1]) {
  const a = await landlordActor(d, auth);
  const snap = await ordersCol(d.db).where("rootId", "==", a.rootId).limit(60).get();
  const items = snap.docs.map((x) => x.data() as Order).filter((o) => o.state === "ready").sort((x, y) => y.createdAt - x.createdAt).slice(0, 25)
    .map((o) => ({ orderId: o.orderId, code: o.reportCode, idLast: o.idLast, createdAt: o.createdAt, summary: o.summary }));
  return { items };
}

// ---------------------------------------------------------------- TENANT (public)
const ipOf = (ip: string | undefined) => sha(`ip:${ip || "unknown"}`);
const otpText = (code: string) => `Samuhia: your verification code is ${code}. Use it to get your rent credit report. Valid for 5 minutes. Do not share it.`;

/** `who` is the signed-in account ("uid:...") when there is one, otherwise the caller's IP; a signed-in caller gets `perHour` instead of the anonymous limit. */
/** `free`: PAY app and the trusted WhatsApp channel get the tenant report at no charge. Desk and other anonymous callers still pay PRICE_TENANT_REPORT_KES. */
export async function ctStart(d: Deps, who: string | undefined, data: { idNumber?: unknown }, perHour: number = PUBLIC_STARTS_PER_HOUR_PER_IP, free = false) {
  const now = d.now();
  await hit(d.db, `tstart:${ipOf(who)}`, perHour, 3_600_000, now, "requests from this device or account");
  const { s, p } = await profileFor(d, data.idNumber);
  await hit(d.db, `tstart-id:${s.key}`, STARTS_PER_DAY_PER_ID, 86_400_000, now, "requests for this ID");
  if (!p) throw new HttpsError("not-found", "We do not have rent payment history for this ID yet.");
  const h = await liveHealth(d.db, p, now);
  if (h.score < MIN_HEALTH_TENANT) throw new HttpsError("failed-precondition", `Your record is not yet strong enough for a credit report (data health ${h.score}/100, needs ${MIN_HEALTH_TENANT}). It improves with recent rent payments and a longer history.`, { health: h.score, min: MIN_HEALTH_TENANT });
  if (!p.contact?.phone) throw new HttpsError("failed-precondition", "There is no mobile number on file for this ID. Ask your landlord to add your phone number in Plot Yangu.");
  const o: Order = { orderId: rid(), kind: "tenant", state: "otp_sent", subjectKey: s.key, idLast: s.id.slice(-3), priceKes: free ? 0 : PRICE_TENANT_REPORT_KES, createdAt: now, expiresAt: now + ORDER_TTL_MS, phoneKey: p.contact.phoneKey, phoneMasked: maskPhone(p.contact.phone), ttlAt: new Date(now + UNPAID_ORDER_TTL_MS) };
  await save(d, o);
  try { const r = await sendOtp(d.db, { actorKey: o.orderId, scope: "credit", ownerPhone: p.contact.phone, phoneKey: p.contact.phoneKey, text: otpText }, d.otp); return { ...(await view(o)), ...r, health: h.score }; }
  catch (e) { await ordersCol(d.db).doc(o.orderId).delete().catch(() => undefined); throw toHttpsError(e); }
}
async function tenantOrder(d: Deps, id: unknown): Promise<Order> { return loadOrder(d, id, "tenant"); }
export async function ctResendOtp(d: Deps, data: { orderId?: unknown }) {
  const o = await tenantOrder(d, data.orderId);
  if (o.state !== "otp_sent") throw new HttpsError("failed-precondition", "This request is already verified.");
  const p = (await d.db.collection("creditProfiles").doc(o.subjectKey).get()).data() as ProfileDoc | undefined;
  if (!p?.contact?.phone) throw new HttpsError("failed-precondition", "There is no mobile number on file for this ID.");
  try { return await sendOtp(d.db, { actorKey: o.orderId, scope: "credit", ownerPhone: p.contact.phone, phoneKey: p.contact.phoneKey, text: otpText }, d.otp); } catch (e) { throw toHttpsError(e); }
}
export async function ctVerifyOtp(d: Deps, data: { orderId?: unknown; code?: unknown }) {
  const o = await tenantOrder(d, data.orderId);
  if (o.state === "otp_sent") {
    try { await verifyOtp(d.db, { actorKey: o.orderId, scope: "credit", code: String(data.code ?? "") }, d.otp); } catch (e) { throw toHttpsError(e); }
    // A tenant who already bought today gets that report back: no second charge for the same day's data.
    const recent = (await ordersCol(d.db).where("subjectKey", "==", o.subjectKey).limit(30).get()).docs.map((x) => x.data() as Order)
      .filter((x) => x.kind === "tenant" && x.state === "ready" && x.orderId !== o.orderId && d.now() - (x.createdAt ?? 0) < TENANT_REUSE_MS).sort((x, y) => y.createdAt - x.createdAt)[0];
    if (recent) { const reused: Order = { ...o, state: "ready", reportCode: recent.reportCode, pdfPath: recent.pdfPath, summary: recent.summary, detail: recent.detail, priceKes: 0 }; await save(d, reused); return view(reused, "You already have today's report."); }
    if (!(o.priceKes > 0)) {   // free channel (PAY app, WhatsApp): no payment step. "paid" is what makes the generator pick the order up.
      const { ttlAt: _ttl, ...rest } = o;
      const freeOrder: Order = { ...rest, state: "paid", paidAt: d.now(), paidReference: "FREE", error: null }; await save(d, freeOrder);
      return view(freeOrder, "Verified. Your report is being prepared.");
    }
    const next: Order = { ...o, state: "payment_required" }; await save(d, next);
    return view(next, `Verified. The report costs KES ${o.priceKes}.`);
  }
  return view(o);
}
export async function ctPay(d: Deps, data: { orderId?: unknown; phone?: unknown }) {
  const o = await tenantOrder(d, data.orderId);
  if (o.state === "otp_sent") throw new HttpsError("permission-denied", "Verify the code sent to your phone first.");
  return view(await chargeOrder(d, o, data.phone), "Check your phone for the M-Pesa prompt.");
}
export async function ctStatus(d: Deps, data: { orderId?: unknown }) {
  const o = await tenantOrder(d, data.orderId);
  if (o.state === "otp_sent") return view(o);
  return view(await refresh(d, o.orderId));
}

export const _test = { sanitizeManual, manualObligations, computeCredit };
