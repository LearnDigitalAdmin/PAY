// Keeps the ledger current: every real change to an invoice or a payment re-derives that tenant's obligation and profile, so the
// score moves with every transaction. A landlord's routine full re-upload rewrites every document with a new sync stamp; the
// field comparison below makes those writes free (no reads), so only genuine transactions cost anything.
import { onDocumentWritten } from "firebase-functions/v2/firestore";
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import * as admin from "firebase-admin";
import { plotDb } from "../mychama/config";
import { BUNDLE_SECRETS } from "../secretsBundle";
import { JOB_QUEUE } from "../scheduler/jobOptions";
import { backfillStep } from "./backfill";
import { refreshProfile, syncInvoice, type Contact } from "./store";
import { toMillis } from "../compliance/freshness";

const OPTS = { region: "africa-south1", memory: "256MiB" as const, timeoutSeconds: 120, maxInstances: 20, retry: false, secrets: BUNDLE_SECRETS };
const INVOICE_FIELDS = ["tenantId", "totalAmount", "amountPaid", "dueDate", "paidDate", "billingMonth", "propertyId", "deleted"];
const PAYMENT_FIELDS = ["amount", "paymentDate", "deleted", "reversed"];
const norm = (v: unknown): unknown => { const t = toMillis(v); return t !== null && typeof v !== "number" ? t : v ?? null; };
const same = (a: Record<string, any> | undefined, b: Record<string, any> | undefined, fields: string[]) => !!a && !!b && fields.every((f) => norm(a[f]) === norm(b[f]));

async function apply(uid: string, invId: string, before?: Record<string, any>, after?: Record<string, any>): Promise<void> {
  const db = plotDb();
  const { keys, contact } = await syncInvoice(db, uid, invId, before, after);
  for (const k of keys) await refreshProfile(db, k, contact && contact.key === k ? { contact: contact.contact as Contact } : {});
  if (!keys.length && contact) {   // nothing to re-score, but the landlord may have changed the tenant's phone or name
    const ref = db.collection("creditProfiles").doc(contact.key), p = (await ref.get()).data();
    if (p && JSON.stringify(p.contact ?? null) !== JSON.stringify(contact.contact)) await ref.update({ contact: contact.contact });
  }
}

export const creditOnInvoiceWrite = onDocumentWritten({ ...OPTS, document: "users/{uid}/invoices/{invId}" }, async (event) => {
  const before = event.data?.before.data(), after = event.data?.after.data();
  if (!before && !after) return;
  if (same(before, after, INVOICE_FIELDS)) return;
  try { await apply(event.params.uid, event.params.invId, before, after); } catch (e) { console.error("credit: invoice sync failed", event.params.uid, event.params.invId, (e as Error).message); }
});

/** A tenant's phone, name, holder or restriction changed: restricted tenants leave the ledger, and the OTP goes to the new number. */
const TENANT_FIELDS = ["phone", "name", "holderId", "isRestricted", "deleted"];
export const creditOnTenantWrite = onDocumentWritten({ ...OPTS, document: "users/{uid}/tenants/{tid}" }, async (event) => {
  const before = event.data?.before.data(), after = event.data?.after.data();
  if (!before && !after) return;
  if (same(before, after, TENANT_FIELDS)) return;
  const { uid, tid } = event.params;
  try {
    const ids: Array<string | number> = [tid]; if (Number.isFinite(Number(tid))) ids.push(Number(tid));
    const inv = await plotDb().collection(`users/${uid}/invoices`).where("tenantId", "in", ids).limit(300).get();
    for (const d of inv.docs) await apply(uid, d.id, d.data(), d.data());
  } catch (e) { console.error("credit: tenant sync failed", uid, tid, (e as Error).message); }
});

export const creditOnPaymentWrite = onDocumentWritten({ ...OPTS, document: "users/{uid}/invoices/{invId}/payments/{payId}" }, async (event) => {
  const before = event.data?.before.data(), after = event.data?.after.data();
  if (same(before, after, PAYMENT_FIELDS)) return;
  const { uid, invId } = event.params;
  try {
    const inv = (await plotDb().doc(`users/${uid}/invoices/${invId}`).get()).data();
    if (inv) await apply(uid, invId, inv, inv);
  } catch (e) { console.error("credit: payment sync failed", uid, invId, (e as Error).message); }
});

/** Daily 04:30 Nairobi: unpaid rent ages without any transaction, so profiles with overdue bills are re-scored every day. */
export const jobCreditDaily = onTaskDispatched({ ...JOB_QUEUE, memory: "512MiB", timeoutSeconds: 540, secrets: BUNDLE_SECRETS }, async () => {
  const db = plotDb(), t0 = Date.now();
  let n = 0, last: FirebaseFirestore.QueryDocumentSnapshot | undefined;
  for (;;) {
    let q = db.collection("creditProfiles").where("hasOpenOverdue", "==", true).orderBy(admin.firestore.FieldPath.documentId()).limit(200);
    if (last) q = q.startAfter(last);
    const snap = await q.get();
    if (snap.empty) break;
    // Mostly waiting on Firestore, so ten at a time cuts the billed wall-clock roughly tenfold.
    for (let i = 0; i < snap.docs.length; i += 10) {
      await Promise.all(snap.docs.slice(i, i + 10).map((d) => refreshProfile(db, d.id).catch((e) => console.error("credit daily: profile failed", d.id, (e as Error).message))));
      n += Math.min(10, snap.docs.length - i);
      if (Date.now() - t0 > 500_000) { console.log(`jobCreditDaily: stopped on time budget after ${n}`); return; }
    }
    last = snap.docs[snap.docs.length - 1];
  }
  console.log(`jobCreditDaily: re-scored ${n} profiles with overdue rent`);
});

/** Every 10 minutes until the existing invoices are all in the ledger (then it returns at once). New data arrives through the triggers. */
export const jobCreditBackfill = onTaskDispatched({ ...JOB_QUEUE, memory: "1GiB", timeoutSeconds: 540, secrets: BUNDLE_SECRETS }, async () => {
  const r = await backfillStep(plotDb(), Date.now(), 450_000);
  if (!r.done || r.users) console.log("jobCreditBackfill", JSON.stringify(r));
});
