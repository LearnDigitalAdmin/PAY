// Contract section 8.1 — byte-identical to AI1's payFingerprint(). UTF-8 input, sha256 hex lowercase.
import { createHash } from "crypto";

export const sha256Hex = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
export const amountMinor = (amount: number): number => Math.round(amount * 100);
export const makeInvoiceKey = (propertyId: number | string, tenantId: number | string, billingMonth: string): string => `${propertyId}:${tenantId}:${billingMonth}`;

export interface FpInput { rootId: string; invoiceKey: string; amount: number; paymentDate: string; method: string; reference?: string | null }

/** exact fingerprint */
export const fp = (i: FpInput): string =>
  sha256Hex(`${i.rootId}|${i.invoiceKey}|${amountMinor(i.amount)}|${i.paymentDate}|${i.method}|${i.reference ?? ""}`);
/** near fingerprint: same invoice, same day */
export const nfp = (i: Pick<FpInput, "rootId" | "invoiceKey" | "paymentDate">): string =>
  sha256Hex(`${i.rootId}|${i.invoiceKey}|${i.paymentDate}`);
/** invoiceKeys/{sha(invoiceKey)} */
export const invoiceKeyDocId = (invoiceKey: string): string => sha256Hex(invoiceKey);

export const TEST_VECTOR = {
  input: "111|7:222:2026-11|500000|2026-11-02|mpesa|QK12ABC",
  sha256: "baabf3fd3373ffadf2443857572b63cd923ce787ec24bb2600a40d6d5b7b7068",
};
