// MIRROR of Register functions/src/shared/feeMath.ts (byte-identical apart from this line). Keep both in sync: the tests use the same vectors.
/**
 * Shule Yangu fee engine — the ONLY place that decides what a parent is charged and what a school receives.
 *
 * All money is an integer number of cents (KES minor units): no floating-point drift on money. Callers never pass an amount
 * from the browser or WhatsApp; the server loads the fee from the student's account and asks this module for the quote.
 *
 * Terms
 *   fee         what the school is owed for this payment (F)
 *   serviceFee  our fee: serviceBps of F, capped (S)
 *   paystackFee Paystack's cut of the WHOLE amount the parent pays, including any cost added on top (r × T)
 *   cost        paystackFee + serviceFee: the "transaction cost" the school decides who carries
 *   parentShare the percentage (0–100) of that cost the parent carries; the school carries the rest
 *
 * Because Paystack also charges on the extra the parent pays, adding exactly r × F would leave the school short. The extra is
 * grossed up so it pays for Paystack's cut of itself:  extra = share × (r·F + S) / (1 − r·share)  (rounded UP to a whole shilling).
 */

export interface FeeRates {
  /** Paystack's rate in basis points (150 = 1.5%). Lives in a settings record, not in code, so a change needs no deploy. */
  paystackBps: number;
  /** Our service fee in basis points of the fee (25 = 0.25%). */
  serviceBps: number;
  /** Our service fee cap, in cents (20000 = KES 200). */
  serviceCapMinor: number;
}

export const DEFAULT_RATES: Readonly<FeeRates> = Object.freeze({ paystackBps: 150, serviceBps: 25, serviceCapMinor: 20_000 });

export interface Quote {
  feeMinor: number;         // F: credited to the student's account
  parentSharePct: number;   // as supplied (integer 0–100)
  serviceFeeMinor: number;  // S
  parentExtraMinor: number; // added on top of the fee for the parent (whole shillings)
  chargeMinor: number;      // T: what the parent pays and what Paystack charges
  paystackFeeMinor: number; // r × T (rounded up: any rounding is ours)
  costMinor: number;        // paystackFee + serviceFee
  schoolBearsMinor: number; // part of the cost taken from the school
  schoolNetMinor: number;   // what the school's subaccount receives
  platformNetMinor: number; // what we keep after Paystack's fee (≈ serviceFee; rounding gaps land here)
  /** Flat amount to send as Paystack `transaction_charge` (goes to our main account) with bearer "account". */
  splitChargeMinor: number;
}

export class FeeMathError extends Error {}

const ceilDiv = (a: number, b: number): number => Math.floor((a + b - 1) / b);

export function validateRates(r: FeeRates): void {
  const ok = Number.isInteger(r.paystackBps) && r.paystackBps >= 0 && r.paystackBps <= 1000
    && Number.isInteger(r.serviceBps) && r.serviceBps >= 0 && r.serviceBps <= 1000
    && Number.isInteger(r.serviceCapMinor) && r.serviceCapMinor >= 0;
  if (!ok) throw new FeeMathError("Invalid fee rates.");
}

/** The amount must be a positive whole number of cents, at least KES 1, and at most KES 10 million. */
export function validateFeeMinor(feeMinor: number): void {
  if (!Number.isSafeInteger(feeMinor) || feeMinor < 100 || feeMinor > 1_000_000_000) {
    throw new FeeMathError("Fee amount must be between KES 1 and KES 10,000,000.");
  }
}

export function validateShare(pct: number): void {
  if (!Number.isInteger(pct) || pct < 0 || pct > 100) throw new FeeMathError("Parent share must be a whole number from 0 to 100.");
}

export function serviceFeeMinor(feeMinor: number, rates: FeeRates = DEFAULT_RATES): number {
  return Math.min(Math.round((feeMinor * rates.serviceBps) / 10_000), rates.serviceCapMinor);
}

export function quote(feeMinor: number, parentSharePct: number, rates: FeeRates = DEFAULT_RATES): Quote {
  validateRates(rates);
  validateFeeMinor(feeMinor);
  validateShare(parentSharePct);

  const S = serviceFeeMinor(feeMinor, rates);
  const R = rates.paystackBps;
  const P = parentSharePct;

  // extra (cents) = P × (R·F + 10000·S) / (1,000,000 − R·P), then rounded up to a whole shilling. Integer maths throughout.
  const numerator = P * (R * feeMinor + 10_000 * S);
  const denominator = 1_000_000 - R * P;
  const extraCents = numerator === 0 ? 0 : ceilDiv(numerator, denominator);
  const parentExtraMinor = ceilDiv(extraCents, 100) * 100;

  const chargeMinor = feeMinor + parentExtraMinor;
  const paystackFeeMinor = ceilDiv(R * chargeMinor, 10_000);
  const costMinor = paystackFeeMinor + S;
  const schoolBearsMinor = Math.max(0, costMinor - parentExtraMinor);
  const schoolNetMinor = feeMinor - schoolBearsMinor;
  const splitChargeMinor = chargeMinor - schoolNetMinor;
  const platformNetMinor = splitChargeMinor - paystackFeeMinor;

  if (schoolNetMinor <= 0 || schoolNetMinor > feeMinor) throw new FeeMathError("Fee is too small to cover the transaction cost.");
  return { feeMinor, parentSharePct, serviceFeeMinor: S, parentExtraMinor, chargeMinor, paystackFeeMinor, costMinor, schoolBearsMinor, schoolNetMinor, platformNetMinor, splitChargeMinor };
}

/** The three standard choices plus the school's own split, for the settings screen's live preview. */
export function previewTable(sampleFeeMinor: number, customSharePct: number | null, rates: FeeRates = DEFAULT_RATES): Array<{ label: string; quote: Quote }> {
  const rows: Array<{ label: string; quote: Quote }> = [
    { label: "Parent pays all", quote: quote(sampleFeeMinor, 100, rates) },
    { label: "School pays all", quote: quote(sampleFeeMinor, 0, rates) },
  ];
  if (customSharePct !== null && customSharePct > 0 && customSharePct < 100) {
    rows.splice(1, 0, { label: `Split (parent ${customSharePct}% / school ${100 - customSharePct}%)`, quote: quote(sampleFeeMinor, customSharePct, rates) });
  }
  return rows;
}
