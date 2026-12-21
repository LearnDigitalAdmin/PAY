/**
 * School fee payments (Shule Yangu) for PAY: resolve the payer's school and student, start an M-PESA prompt with Paystack,
 * and — from the Paystack webhook — verify the charge and credit the student's account exactly once.
 *
 * Money rules:
 *  - Amounts, the school's split and the subaccount are ALWAYS taken from Firestore and computed here. Nothing money-related
 *    is accepted from the caller except "how much of the balance to pay" and the payer's phone.
 *  - A payment starts only when school + student resolve to exactly one record AND the payer typed the child's first name.
 *    Anything ambiguous raises a fee flag (Desk reviews) and starts nothing.
 *  - The webhook re-verifies with Paystack, re-computes the quote from the stored inputs and rejects any amount mismatch.
 */
import * as crypto from "crypto";
import axios from "axios";
import { PAYSTACK_API_BASE, PAYSTACK_SECRET_KEY } from "../desk/paystack";
import { getOrCreateFlatSplit } from "../desk/split";
import { checkSafaricomPhone } from "../phone/safaricom";
import { alertOps } from "../lmm/alert";
import { FEE_COL, feeDb } from "./db";
import { ALPHABET, checkPayCode } from "./payCode";
import { DEFAULT_RATES, FeeMathError, FeeRates, quote, validateRates } from "./feeMath";
import { allocatePayment, OwedItem, totalOwedMinor } from "./ledger";
import { raiseFeeFlag } from "./flags";
import { makeChallenge, readChallenge, SCHOOLFEE_API_KEY } from "./auth";

export const PAY_REF_PREFIX = "SFP_";
const CHALLENGE_TTL_MS = 10 * 60_000;
const MAX_NAME_ATTEMPTS = 2;
const PHONE_PAYMENTS_PER_DAY = 10;
const PENDING_WINDOW_MS = 3 * 60_000;

export type Fail = { ok: false; code: string; message: string };
const fail = (code: string, message: string): Fail => ({ ok: false, code, message });
const sha = (s: string): string => crypto.createHash("sha256").update(s).digest("hex");
const rand = (len: number): string => Array.from({ length: len }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join("");
const isExists = (e: unknown): boolean => (e as { code?: unknown })?.code === 6 || /ALREADY_EXISTS/.test(String((e as Error)?.message));

export const normaliseAdmissionNo = (raw: string): string => raw.trim().toUpperCase().replace(/\s+/g, "");
const firstNameKey = (s: string): string => (s.trim().split(/\s+/)[0] ?? "").toLowerCase().replace(/[^a-z\u00c0-\u024f]/g, "");
export const maskName = (s: string): string => s.trim().split(/\s+/).map((w) => (w ? `${w[0]}***` : "")).join(" ");

interface SchoolDoc { name?: string; supportAgents?: Record<string, unknown> | null }
interface SettingsDoc { parentSharePct?: unknown; payCode?: unknown }
interface SettlementDoc { subaccountCode?: unknown; status?: unknown; holdUntil?: unknown }
interface StudentDoc { name?: string; schoolId?: string; admissionNo?: string; classCode?: string; archived?: boolean }
export interface Charge { name: string; termKey: string; amountMinor: number; paidMinor: number; balanceMinor: number; dueAt: number; source: string }
interface AccountDoc { charges?: Record<string, Charge>; creditMinor?: number; owedMinor?: number; paidMinor?: number }

export async function loadRates(): Promise<FeeRates> {
  try {
    const d = (await feeDb().doc(`${FEE_COL.config}/fees`).get()).data() as Partial<FeeRates> | undefined;
    if (!d) return { ...DEFAULT_RATES };
    const r: FeeRates = { paystackBps: d.paystackBps ?? DEFAULT_RATES.paystackBps, serviceBps: d.serviceBps ?? DEFAULT_RATES.serviceBps, serviceCapMinor: d.serviceCapMinor ?? DEFAULT_RATES.serviceCapMinor };
    validateRates(r);
    return r;
  } catch { return { ...DEFAULT_RATES }; }
}

/** Fee collection is on only when the school chose who pays, Desk verified the settlement account and the 24h hold has passed. */
export function collectionState(settings: SettingsDoc | undefined, settlement: SettlementDoc | undefined, now: number):
  { active: true; sharePct: number; subaccount: string } | { active: false } {
  const share = settings?.parentSharePct;
  if (!Number.isInteger(share) || (share as number) < 0 || (share as number) > 100) return { active: false };
  const sub = settlement?.subaccountCode;
  if (settlement?.status !== "verified" || typeof sub !== "string" || !sub.startsWith("ACCT_")) return { active: false };
  if (typeof settlement.holdUntil === "number" && now < settlement.holdUntil) return { active: false };
  return { active: true, sharePct: share as number, subaccount: sub };
}

async function rateOk(bucket: string, max: number, windowMs: number): Promise<boolean> {
  const ref = feeDb().doc(`${FEE_COL.attempts}/rl_${sha(bucket).slice(0, 24)}_${Math.floor(Date.now() / windowMs)}`);
  return feeDb().runTransaction(async (tx) => {
    const n = ((await tx.get(ref)).data() as { n?: number } | undefined)?.n ?? 0;
    if (n >= max) return false;
    tx.set(ref, { n: n + 1, exp: Date.now() + windowMs * 2 });
    return true;
  });
}

async function loadSchool(schoolId: string) {
  const db = feeDb();
  const [school, settings, settlement] = await Promise.all([
    db.doc(`${FEE_COL.schools}/${schoolId}`).get(), db.doc(`${FEE_COL.settings}/${schoolId}`).get(), db.doc(`${FEE_COL.settlement}/${schoolId}`).get(),
  ]);
  return { school: school.data() as SchoolDoc | undefined, settings: settings.data() as SettingsDoc | undefined, settlement: settlement.data() as SettlementDoc | undefined };
}

// ──────────────────────────────────────────────────────────────────────────────────────────────── 1. resolve
export async function resolvePayer(input: Record<string, unknown>, now = Date.now()):
  Promise<Fail | { ok: true; challenge: string; schoolName: string; studentMasked: string; classCode: string }> {
  const phone = checkSafaricomPhone(input.payerPhone);
  if (!phone.ok) return fail("BAD_PHONE", phone.message);
  if (!(await rateOk(`resolve|${phone.e164}`, 30, 3_600_000))) return fail("RATE", "Too many tries. Please wait an hour and try again.");
  const code = checkPayCode(input.payCode);
  const adm = typeof input.admissionNo === "string" ? normaliseAdmissionNo(input.admissionNo) : "";
  if (!code.ok) return fail("BAD_CODE", "That school code is not valid. Please check it and try again.");
  if (adm.length < 2 || adm.length > 24 || !/^[A-Z0-9/-]+$/.test(adm)) return fail("BAD_ADMISSION", "Please enter the admission number exactly as the school gave it.");

  const db = feeDb();
  const codeDoc = (await db.doc(`${FEE_COL.schoolCodes}/${code.code}`).get()).data() as { schoolId?: string } | undefined;
  if (!codeDoc?.schoolId) return fail("BAD_CODE", "That school code is not valid. Please check it and try again.");
  const schoolId = codeDoc.schoolId;
  const { school, settings, settlement } = await loadSchool(schoolId);
  if (!school) return fail("BAD_CODE", "That school code is not valid. Please check it and try again.");
  const flagBase = { payCodeEntered: code.code, admissionNoEntered: adm, payerPhone: phone.e164, schools: [{ schoolId, name: school.name ?? schoolId, supportAgents: school.supportAgents }], now };
  if (settings?.payCode !== code.code) { // the code table and the school's own record disagree: never guess which school is meant
    await raiseFeeFlag({ kind: "pay_code_not_unique", ...flagBase });
    return fail("FLAGGED", "We need to verify this school code. A Desk agent will contact you. No money has been taken.");
  }
  if (!collectionState(settings, settlement, now).active) return fail("NOT_ACCEPTING", "This school is not yet set up to receive fee payments here. Please ask the school.");

  const found = (await db.collection(FEE_COL.students).where("schoolId", "==", schoolId).where("admissionNo", "==", adm).limit(3).get())
    .docs.filter((d) => !(d.data() as StudentDoc).archived);
  if (found.length === 0) return fail("STUDENT_NOT_FOUND", "We could not find that admission number at this school. Please check and try again.");
  if (found.length > 1) {
    await raiseFeeFlag({ kind: "student_not_unique", ...flagBase });
    return fail("FLAGGED", "We need to verify this admission number. A Desk agent will contact you. No money has been taken.");
  }
  const st = found[0].data() as StudentDoc;
  const challenge = makeChallenge(SCHOOLFEE_API_KEY.value(), { v: 1, sc: schoolId, st: found[0].id, ph: sha(phone.e164).slice(0, 16), exp: now + CHALLENGE_TTL_MS });
  return { ok: true, challenge, schoolName: school.name ?? "School", studentMasked: maskName(st.name ?? ""), classCode: st.classCode ?? "" };
}

// ──────────────────────────────────────────────────────────────────────────────────────────────── 2. pay
export async function startPayment(input: Record<string, unknown>, now = Date.now()):
  Promise<Fail | { ok: true; reference: string; displayText: string; feeMinor: number; parentExtraMinor: number; chargeMinor: number; balanceMinor: number }> {
  const ch = readChallenge(SCHOOLFEE_API_KEY.value(), input.challenge, now);
  if (!ch) return fail("CHALLENGE_EXPIRED", "That took too long. Please start again.");
  const phone = checkSafaricomPhone(input.phone);
  if (!phone.ok) return fail("BAD_PHONE", phone.message);
  const db = feeDb();

  const attemptsRef = db.doc(`${FEE_COL.attempts}/c_${sha(String(input.challenge)).slice(0, 24)}`);
  const used = ((await attemptsRef.get()).data() as { n?: number } | undefined)?.n ?? 0;
  const flaggedMsg = "We need to verify this payment. A Desk agent will contact you. No money has been taken.";
  if (used >= MAX_NAME_ATTEMPTS) return fail("FLAGGED", flaggedMsg);

  const stSnap = await db.doc(`${FEE_COL.students}/${ch.st}`).get();
  const st = stSnap.data() as StudentDoc | undefined;
  if (!st || st.schoolId !== ch.sc || st.archived) return fail("STUDENT_NOT_FOUND", "We could not find that student. Please start again.");
  const { school, settings, settlement } = await loadSchool(ch.sc);
  if (!school) return fail("NOT_ACCEPTING", "This school is not yet set up to receive fee payments here. Please ask the school.");

  const typed = firstNameKey(typeof input.confirmName === "string" ? input.confirmName : "");
  if (typed.length < 2 || typed !== firstNameKey(st.name ?? "")) {
    const n = used + 1;
    await attemptsRef.set({ n, exp: now + 86_400_000 });
    if (n >= MAX_NAME_ATTEMPTS) {
      await raiseFeeFlag({ kind: "confirmation_failed", payCodeEntered: String(settings?.payCode ?? ""), admissionNoEntered: st.admissionNo, payerPhone: phone.e164, schools: [{ schoolId: ch.sc, name: school.name ?? ch.sc, supportAgents: school.supportAgents }], now });
      return fail("FLAGGED", flaggedMsg);
    }
    return fail("NAME_MISMATCH", "That name does not match the student. You have one more try.");
  }

  const state = collectionState(settings, settlement, now);
  if (!state.active) return fail("NOT_ACCEPTING", "This school is not yet set up to receive fee payments here. Please ask the school.");

  const account = (await db.doc(`${FEE_COL.accounts}/${ch.sc}_${ch.st}`).get()).data() as AccountDoc | undefined;
  const items = chargesToItems(account?.charges);
  const owed = totalOwedMinor(items);
  if (owed <= 0) return fail("NOTHING_DUE", "There is no fee balance due for this student. Thank you!");
  const amount = input.amountMinor === undefined || input.amountMinor === null ? owed : input.amountMinor;
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 100) return fail("BAD_AMOUNT", "Please enter an amount of at least KES 1.");
  if (amount > owed) return fail("BAD_AMOUNT", "That is more than the balance due. Please enter the balance or less.");

  if (!(await rateOk(`pay|${phone.e164}`, PHONE_PAYMENTS_PER_DAY, 86_400_000))) return fail("RATE", "Too many payment attempts today. Please try again tomorrow.");
  const recent = (await db.collection(FEE_COL.payments).where("studentId", "==", ch.st).where("status", "==", "pending").limit(5).get())
    .docs.some((d) => now - Number((d.data() as { createdAt?: number }).createdAt) < PENDING_WINDOW_MS);
  if (recent) return fail("PENDING_EXISTS", "A payment for this student is still waiting. Please finish it on your phone, or wait 3 minutes.");

  const rates = await loadRates();
  let q;
  try { q = quote(amount, state.sharePct, rates); } catch (e) {
    if (e instanceof FeeMathError) return fail("BAD_AMOUNT", e.message);
    throw e;
  }
  const splitCode = await getOrCreateFlatSplit([{ subaccount: state.subaccount, amountMinor: q.schoolNetMinor }], "schoolfee", q.chargeMinor);
  const reference = `${PAY_REF_PREFIX}${ch.sc}_${now.toString(36)}${crypto.randomBytes(3).toString("hex")}`.slice(0, 60);
  await db.doc(`${FEE_COL.payments}/${reference}`).create({
    reference, schoolId: ch.sc, studentId: ch.st, payerPhone: phone.e164, status: "initiating", createdAt: now,
    feeMinor: q.feeMinor, parentSharePct: q.parentSharePct, rates, subaccount: state.subaccount, splitCode,
    serviceFeeMinor: q.serviceFeeMinor, parentExtraMinor: q.parentExtraMinor, chargeMinor: q.chargeMinor, schoolNetMinor: q.schoolNetMinor, platformNetMinor: q.platformNetMinor,
  });
  try {
    const res = await axios.post(`${PAYSTACK_API_BASE}/charge`, {
      email: `schoolfee.${ch.sc}@samuhia.co.ke`, amount: q.chargeMinor, currency: "KES", reference, split_code: splitCode,
      mobile_money: { phone: phone.e164, provider: "mpesa" },
      metadata: { chargeType: "school_fee", schoolId: ch.sc, studentId: ch.st, feeMinor: q.feeMinor },
    }, { headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY.value()}`, "Content-Type": "application/json" }, timeout: 30_000 });
    if (!res.data?.status) throw new Error(res.data?.message || "Paystack refused the charge");
    await db.doc(`${FEE_COL.payments}/${reference}`).update({ status: "pending" });
    return { ok: true, reference, displayText: String(res.data.data?.display_text || "Check your phone for the M-PESA prompt"), feeMinor: q.feeMinor, parentExtraMinor: q.parentExtraMinor, chargeMinor: q.chargeMinor, balanceMinor: owed - q.feeMinor };
  } catch (err) {
    await db.doc(`${FEE_COL.payments}/${reference}`).update({ status: "failed", error: "start_failed" });
    const msg = (err as { response?: { data?: { message?: string } } })?.response?.data?.message || (err as Error)?.message || "";
    return fail("START_FAILED", `The payment could not be started${msg ? `: ${String(msg).slice(0, 80)}` : "."}`);
  }
}

export function chargesToItems(charges: Record<string, Charge> | undefined): OwedItem[] {
  return Object.entries(charges ?? {}).map(([id, c]) => ({ id, dueAt: Number(c.dueAt) || 0, balanceMinor: Math.max(0, Number(c.balanceMinor) || 0) }));
}

export async function paymentStatus(reference: unknown): Promise<Fail | { ok: true; status: string; receiptNo: string | null; chargeMinor: number }> {
  if (typeof reference !== "string" || !reference.startsWith(PAY_REF_PREFIX)) return fail("NOT_FOUND", "Payment not found.");
  const p = (await feeDb().doc(`${FEE_COL.payments}/${reference}`).get()).data() as { status?: string; receiptNo?: string; chargeMinor?: number } | undefined;
  if (!p) return fail("NOT_FOUND", "Payment not found.");
  return { ok: true, status: p.status ?? "unknown", receiptNo: p.receiptNo ?? null, chargeMinor: p.chargeMinor ?? 0 };
}

// ──────────────────────────────────────────────────────────────────────────────────────────────── 3. settle (webhook)
async function verifyCharge(reference: string): Promise<{ ok: boolean; amount: number; fees: number }> {
  try {
    const res = await axios.get(`${PAYSTACK_API_BASE}/transaction/verify/${encodeURIComponent(reference)}`, { headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY.value()}` }, timeout: 20_000 });
    const d = res.data?.data;
    return { ok: res.data?.status === true && d?.status === "success" && d?.reference === reference && d?.currency === "KES", amount: Number(d?.amount), fees: Number.isFinite(Number(d?.fees)) ? Number(d.fees) : 0 };
  } catch { return { ok: false, amount: NaN, fees: 0 }; }
}

interface PaymentDoc {
  reference: string; schoolId: string; studentId: string; payerPhone: string; status: string; feeMinor: number; parentSharePct: number;
  rates: FeeRates; chargeMinor: number; schoolNetMinor: number; parentExtraMinor: number; serviceFeeMinor: number; platformNetMinor: number;
}

export async function settleFeePayment(reference: string, webhookAmount: number, now = Date.now()): Promise<"credited" | "ignored" | "rejected"> {
  const db = feeDb();
  const pref = db.doc(`${FEE_COL.payments}/${reference}`);
  const p = (await pref.get()).data() as PaymentDoc | undefined;
  if (!p) { await alertOps("PLAN_MISMATCH", `school fee charge ${reference} has no record`); return "rejected"; }
  if (p.status === "success") return "ignored";

  const v = await verifyCharge(reference);
  if (!v.ok) { await alertOps("PAYMENT_UNVERIFIED", `Paystack does not confirm ${reference}`); return "rejected"; }
  let expected = -1;
  try { expected = quote(p.feeMinor, p.parentSharePct, p.rates).chargeMinor; } catch { /* tampered record: falls through to the mismatch */ }
  if (v.amount !== p.chargeMinor || v.amount !== expected || (Number.isFinite(webhookAmount) && webhookAmount !== v.amount)) {
    await pref.update({ status: "rejected_amount", paidMinor: v.amount });
    await alertOps("AMOUNT_MISMATCH", `${reference} paid ${v.amount}, expected ${expected}/${p.chargeMinor}. Needs a manual refund.`);
    return "rejected";
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    const receiptNo = `SYR-${new Date(now).toISOString().slice(2, 4)}${new Date(now).toISOString().slice(5, 7)}-${rand(6)}`;
    try {
      const out = await db.runTransaction(async (tx) => {
        const aref = db.doc(`${FEE_COL.accounts}/${p.schoolId}_${p.studentId}`);
        const [ps, as] = await Promise.all([tx.get(pref), tx.get(aref)]);
        if ((ps.data() as PaymentDoc).status === "success") return "ignored" as const;
        const acc = (as.data() ?? {}) as AccountDoc;
        const charges: Record<string, Charge> = JSON.parse(JSON.stringify(acc.charges ?? {}));
        const r = allocatePayment(chargesToItems(charges), p.feeMinor);
        for (const a of r.allocations) {
          const c = charges[a.itemId];
          c.paidMinor = (c.paidMinor || 0) + a.appliedMinor;
          c.balanceMinor = a.remainingMinor;
        }
        const owed = Object.values(charges).reduce((n, c) => n + Math.max(0, c.balanceMinor), 0);
        const credit = (acc.creditMinor ?? 0) + r.creditMinor;
        const [sch, st] = await Promise.all([tx.get(db.doc(`${FEE_COL.schools}/${p.schoolId}`)), tx.get(db.doc(`${FEE_COL.students}/${p.studentId}`))]);
        const rcpt = {
          receiptNo, verifyCode: rand(8), reference, schoolId: p.schoolId, schoolName: (sch.data() as SchoolDoc | undefined)?.name ?? "", studentId: p.studentId,
          studentName: (st.data() as StudentDoc | undefined)?.name ?? "", admissionNo: (st.data() as StudentDoc | undefined)?.admissionNo ?? "",
          amountMinor: p.feeMinor, parentExtraMinor: p.parentExtraMinor, chargedMinor: p.chargeMinor, allocations: r.allocations.map((a) => ({ itemId: a.itemId, name: charges[a.itemId]?.name ?? "", appliedMinor: a.appliedMinor })),
          creditAddedMinor: r.creditMinor, balanceAfterMinor: owed, payerPhoneLast4: p.payerPhone.slice(-4), paidAt: now,
        };
        tx.update(aref, { charges, owedMinor: owed, creditMinor: credit, paidMinor: (acc.paidMinor ?? 0) + r.totalAppliedMinor, lastPaymentAt: now });
        tx.update(pref, { status: "success", paidAt: now, receiptNo, paystackFeeActualMinor: v.fees, paidMinor: v.amount });
        tx.create(db.doc(`${FEE_COL.receipts}/${receiptNo}`), rcpt);
        tx.create(db.doc(`${FEE_COL.notifications}/${reference}`), { kind: "receipt", status: "queued", to: p.payerPhone, receiptNo, schoolId: p.schoolId, studentId: p.studentId, createdAt: now });
        return "credited" as const;
      });
      return out;
    } catch (e) {
      if (isExists(e) && attempt < 2) continue; // receipt number collision: pick another
      throw e;
    }
  }
  return "rejected";
}

export async function markFeePaymentFailed(reference: string, reason: unknown): Promise<void> {
  const ref = feeDb().doc(`${FEE_COL.payments}/${reference}`);
  const p = (await ref.get()).data() as { status?: string } | undefined;
  if (p && (p.status === "pending" || p.status === "initiating")) await ref.update({ status: "failed", error: String(reason ?? "").slice(0, 200) });
}

// ──────────────────────────────────────────────────────────────────────────────────────────────── 4. receipts
export async function verifyReceipt(input: Record<string, unknown>): Promise<Fail | { ok: true; valid: boolean; schoolName?: string; studentMasked?: string; amountMinor?: number; paidAt?: number; receiptNo?: string }> {
  const no = typeof input.receiptNo === "string" ? input.receiptNo.trim().toUpperCase() : "";
  const code = typeof input.verifyCode === "string" ? input.verifyCode.trim().toUpperCase() : "";
  if (!/^SYR-\d{4}-[A-Z0-9]{6}$/.test(no) || !/^[A-Z0-9]{8}$/.test(code)) return { ok: true, valid: false };
  if (!(await rateOk(`verify|${no}`, 10, 3_600_000))) return fail("RATE", "Too many checks. Please try again later.");
  const r = (await feeDb().doc(`${FEE_COL.receipts}/${no}`).get()).data() as { verifyCode?: string; schoolName?: string; studentName?: string; amountMinor?: number; paidAt?: number } | undefined;
  if (!r || !r.verifyCode || r.verifyCode !== code) return { ok: true, valid: false };
  return { ok: true, valid: true, schoolName: r.schoolName, studentMasked: maskName(r.studentName ?? ""), amountMinor: r.amountMinor, paidAt: r.paidAt, receiptNo: no };
}
