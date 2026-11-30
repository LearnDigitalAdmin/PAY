// A completed Paystack rent payment goes through the SAME gate as a manual entry (contract 8.2), so a manual entry for the same
// invoice and day is caught as a paystack_vs_manual conflict instead of being counted twice.
import type * as admin from "firebase-admin";
import { applyPayment } from "./gate";
import { nairobi } from "./jobs";
import { HO_OFFICE_ID } from "./types";

export type PaystackGate = "applied" | "duplicate" | "held" | "skipped";

/**
 * 'held' means the payment collided with a different manual entry: it is recorded in a conflict and the invoice must NOT be credited
 * until pmsResolveConflict decides. 'skipped' means the gate could not run (invoice not synced yet, or a read failed): the caller
 * credits the invoice exactly as before, so rent is never lost to a bookkeeping failure.
 */
export async function gatePaystackRent(db: admin.firestore.Firestore, rootId: string, invoiceId: string, reference: string, rentKes: number, method: string): Promise<PaystackGate> {
  try {
    const [rootSnap, invSnap] = await Promise.all([db.doc(`users/${rootId}`).get(), db.doc(`users/${rootId}/invoices/${invoiceId}`).get()]);
    const inv = invSnap.data();
    if (!inv || !rootSnap.exists) return "skipped";
    const propertyId = Number(inv.propertyId), tenantId = Number(inv.tenantId), invId = Number(invoiceId);
    if (!Number.isSafeInteger(propertyId) || !Number.isSafeInteger(tenantId) || !Number.isSafeInteger(invId) || !inv.billingMonth) return "skipped";
    const prop = (await db.doc(`users/${rootId}/properties/${propertyId}`).get()).data() ?? {};
    const officeId = String(prop.officeId || HO_OFFICE_ID);
    const r = await applyPayment(db, rootSnap.data() ?? {}, {
      rootId, invoiceId: invId, propertyId, tenantId, billingMonth: String(inv.billingMonth), amount: rentKes, paymentDate: nairobi().date,
      method: method || "mpesa", reference, source: "paystack", actor: { uid: "paystack", role: "paystack", officeId }, officeId,
      assignedAgentUids: Array.isArray(prop.assignedAgentUids) ? prop.assignedAgentUids.map(String) : [], uid: `ps_${reference}`,
    }, { creditInvoice: false });
    return r.result === "conflict" ? "held" : r.result;
  } catch (e) { console.error(`gatePaystackRent ${reference} failed (invoice is credited the old way):`, (e as Error).message); return "skipped"; }
}
