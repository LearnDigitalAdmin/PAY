// M-Pesa payments for credit orders. Company revenue (no desk, no split): the customer pays exactly the server-side price and we
// absorb the gateway fee. References: CSP_<orderId>_<ts> (landlord screening) and CTP_<orderId>_<ts> (tenant's own report).
import * as admin from "firebase-admin";

type Db = admin.firestore.Firestore;
const REFERENCE = /^(CSP|CTP)_([a-f0-9]{16})_[a-z0-9]+$/;
export const isCreditReference = (ref: string): boolean => ref.startsWith("CSP_") || ref.startsWith("CTP_");
export const ordersCol = (db: Db) => db.collection("creditOrders");

/** Idempotent. Called by the Paystack webhook and by the status poll when the webhook is late. */
export async function settleCreditPayment(db: Db, reference: string, data: Record<string, unknown>, metadata: Record<string, unknown>): Promise<void> {
  const m = REFERENCE.exec(reference);
  if (!m || String(metadata.orderId ?? m[2]) !== m[2]) { console.error(`Credit: unusable reference/metadata for ${reference}`); return; }
  const orderId = m[2], kind = m[1] === "CSP" ? "screening" : "tenant";
  const amountKobo = Math.round(Number(data.amount)), gross = amountKobo / 100;
  const fees = data.fees ? Number(data.fees) / 100 : 0;
  const received = data.amount_received ? Number(data.amount_received) / 100 : gross - fees;
  const ref = ordersCol(db).doc(orderId);

  const outcome = await db.runTransaction(async (tx) => {
    const d = (await tx.get(ref)).data();
    if (!d || d.kind !== kind) return "missing" as const;
    if (d.state === "paid" || d.state === "generating" || d.state === "ready") {
      if (d.paidReference && d.paidReference !== reference) {   // a second M-Pesa prompt was also paid: ops refunds it
        tx.set(db.collection("creditRefundsDue").doc(reference), { reference, orderId, kind, amountKes: gross, firstReference: d.paidReference, createdAt: admin.firestore.FieldValue.serverTimestamp(), status: "open" });
      }
      return "already" as const;
    }
    if (amountKobo !== Number(d.priceKes) * 100) {
      tx.update(ref, { state: "failed", error: { code: "AMOUNT_MISMATCH", message: "The payment amount did not match. Please contact support." } });
      tx.set(db.collection("creditRefundsDue").doc(reference), { reference, orderId, kind, amountKes: gross, reason: "amount_mismatch", createdAt: admin.firestore.FieldValue.serverTimestamp(), status: "open" });
      return "mismatch" as const;
    }
    tx.update(ref, { ttlAt: admin.firestore.FieldValue.delete(), state: "paid", paidReference: reference, paidAt: Date.now(), error: null, grossAmount: gross, paystackFees: fees, amountReceived: received });
    tx.set(db.collection("platform_revenue").doc(reference), {
      reference, type: kind === "screening" ? "credit_screening" : "credit_tenant_report", orderId, grossAmount: gross, paystackFees: fees, netRevenue: received, status: "success",
      createdAt: admin.firestore.FieldValue.serverTimestamp(), paidAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    tx.set(db.collection("platform_stats").doc("totals"), {
      totalCreditReports: admin.firestore.FieldValue.increment(1), totalCreditRevenue: admin.firestore.FieldValue.increment(received), lastCreditReportDate: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });
    return "paid" as const;
  });
  console.log(`Credit payment ${reference}: ${outcome}`);
}

/** charge.failed from Paystack: the user may try again. */
export async function failCreditPayment(db: Db, reference: string, reason: unknown): Promise<void> {
  const m = REFERENCE.exec(reference); if (!m) return;
  const ref = ordersCol(db).doc(m[2]);
  await db.runTransaction(async (tx) => {
    const d = (await tx.get(ref)).data();
    if (!d || d.state !== "payment_pending" || d.reference !== reference) return;
    tx.update(ref, { state: "payment_required", error: { code: "PAYMENT_FAILED", message: "The M-Pesa payment was not completed. You can try again." }, failureReason: String(reason ?? "").slice(0, 200) });
  });
}
