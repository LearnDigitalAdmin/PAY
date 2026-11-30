// Contract section 8.2 — the money gate. ONE implementation used by PAY (Paystack), the DESK delegate and anything else
// that writes money with the Admin SDK. Clients run the same protocol through the rules.
import * as admin from "firebase-admin";
import { randomUUID } from "crypto";
import { auditEntry } from "./audit";
import { fp as mkFp, invoiceKeyDocId, makeInvoiceKey, nfp as mkNfp } from "./fingerprint";
import { nowIso, notificationSet, ownerAuthUid } from "./notify";
import { HO_OFFICE_ID, type ActorRef, type ConflictKind, type Contender, type PaymentDoc, type PaymentSource, type SyncConflict } from "./types";

export interface GatePaymentInput {
  rootId: string; invoiceId: number; propertyId: number; tenantId: number; billingMonth: string;
  amount: number; paymentDate: string; method: string; reference?: string; source: PaymentSource;
  actor: ActorRef; officeId: string; assignedAgentUids?: string[]; notes?: string; uid?: string;
}
export type GateResult =
  | { result: "applied"; paymentUid: string; overpay: boolean; conflictId?: string }
  | { result: "duplicate"; paymentUid: string }
  | { result: "conflict"; conflictId: string };

const r2 = (n: number): number => Math.round(n * 100) / 100;
const uuid = (): string => randomUUID();

export function buildPayment(i: GatePaymentInput, uid: string, status: PaymentDoc["status"] = "applied"): PaymentDoc {
  const key = makeInvoiceKey(i.propertyId, i.tenantId, i.billingMonth);
  const at = nowIso();
  return JSON.parse(JSON.stringify({
    uid, invoiceId: i.invoiceId, invoiceKey: key, propertyId: i.propertyId, tenantId: i.tenantId,
    amount: r2(i.amount), paymentDate: i.paymentDate, method: i.method, reference: i.reference, source: i.source, status,
    fp: mkFp({ rootId: i.rootId, invoiceKey: key, amount: i.amount, paymentDate: i.paymentDate, method: i.method, reference: i.reference }),
    nfp: mkNfp({ rootId: i.rootId, invoiceKey: key, paymentDate: i.paymentDate }),
    notes: i.notes, officeId: i.officeId, assignedAgentUids: i.assignedAgentUids ?? [],
    createdBy: i.actor, updatedBy: i.actor, rev: 1, updatedAt: at, userId: i.rootId, localId: undefined,
  })) as PaymentDoc;
}

const contender = (p: PaymentDoc, actor: ActorRef, source: PaymentSource | "invoice"): Contender => ({
  actor, at: nowIso(), source, amount: p.amount, paymentDate: p.paymentDate, method: p.method, reference: p.reference, payload: p as unknown as Record<string, unknown>,
});

/**
 * First come, first served (server clock). Everything in ONE transaction:
 *  exact key exists -> drop (audit payment.dedupe) | near key with another fp -> conflict, payment HELD |
 *  else write paymentKeys/{fp} (+ ps_{reference}), paymentNear/{nfp}, the payment, and credit the invoice.
 * `creditInvoice:false` lets a caller that credits the invoice itself (legacy paths) skip the invoice update.
 */
export async function applyPayment(db: admin.firestore.Firestore, root: Record<string, any>, i: GatePaymentInput, opts: { creditInvoice?: boolean } = {}): Promise<GateResult> {
  const { rootId } = i;
  const uid = i.uid ?? uuid();
  const pay = buildPayment(i, uid);
  const keyRef = db.doc(`users/${rootId}/paymentKeys/${pay.fp}`);
  const psRef = i.source === "paystack" && i.reference ? db.doc(`users/${rootId}/paymentKeys/ps_${i.reference}`) : null;
  const nearRef = db.doc(`users/${rootId}/paymentNear/${pay.nfp}`);
  const invRef = db.doc(`users/${rootId}/invoices/${i.invoiceId}`);
  const payRef = invRef.collection("payments").doc(uid);
  const office = i.officeId && i.officeId !== HO_OFFICE_ID ? (await db.doc(`users/${rootId}/offices/${i.officeId}`).get()).data() : undefined;
  const audience = [...new Set([ownerAuthUid(rootId, root), ...(office?.adminUid ? [office.adminUid as string] : [])])];

  return db.runTransaction(async (t) => {
    const [key, ps, near, inv, applied] = await Promise.all([
      t.get(keyRef), psRef ? t.get(psRef) : null, t.get(nearRef), t.get(invRef), t.get(invRef.collection("payments").where("status", "==", "applied")),
    ]);
    // 1) exact duplicate (a redelivered webhook, a re-flushed outbox)
    if (key.exists || ps?.exists) {
      const dup = (key.exists ? key.data() : ps!.data())?.paymentUid as string | undefined;
      const a = auditEntry(db, rootId, { actor: i.actor, officeId: i.officeId, action: "payment.dedupe", entity: { kind: "payment", id: dup ?? uid }, summary: `Duplicate ${i.source} payment dropped (${pay.invoiceKey})` });
      t.set(a.ref, a.data);
      return { result: "duplicate" as const, paymentUid: dup ?? uid };
    }
    // 2) same invoice + same day, different exact key: HOLD this one and open a conflict
    if (near.exists && near.data()?.fp !== pay.fp) {
      const first = near.data()!;
      const firstSnap = await t.get(invRef.collection("payments").doc(String(first.paymentUid)));
      const firstPay = (firstSnap.data() ?? { uid: first.paymentUid, amount: first.amount, paymentDate: pay.paymentDate, method: "", source: "manual" }) as PaymentDoc;
      const kind: ConflictKind = firstPay.source === "paystack" || i.source === "paystack" ? "paystack_vs_manual" : "payment_amount";
      const conflictId = `cf_${pay.nfp.slice(0, 16)}_${pay.fp.slice(0, 8)}`;
      const cRef = db.doc(`users/${rootId}/syncConflicts/${conflictId}`);
      if ((await t.get(cRef)).exists) return { result: "conflict" as const, conflictId };
      const c: SyncConflict = {
        id: conflictId, kind, invoiceKey: pay.invoiceKey, propertyId: i.propertyId, officeId: i.officeId,
        first: { ...contender(firstPay, (first.actor ?? firstPay.createdBy ?? i.actor) as ActorRef, firstPay.source), at: String(first.at ?? nowIso()) },
        second: contender(pay, i.actor, i.source), status: "open", createdAt: nowIso(),
        nag: { count: 0, lastAt: null, level: 0, escalatedAt: null },
      };
      t.set(cRef, JSON.parse(JSON.stringify(c)));
      if (firstSnap.exists) t.update(firstSnap.ref, { hasOpenConflict: true });   // 8.3: the first contender stays applied but is flagged
      if (inv.exists) t.update(invRef, { hasOpenConflict: true });
      for (const to of audience) {
        const n = notificationSet(db, rootId, `cf_${conflictId}_${to}`, { toUid: to, kind: "conflict", title: "Payment conflict needs a decision", body: `Two different payments were recorded for ${pay.invoiceKey} on ${pay.paymentDate}.`, link: `/logs?conflict=${conflictId}`, persistent: true });
        t.set(n.ref, n.data);
      }
      const a = auditEntry(db, rootId, { actor: i.actor, officeId: i.officeId, action: "payment.conflict", entity: { kind: "conflict", id: conflictId }, summary: `${kind} on ${pay.invoiceKey}` });
      t.set(a.ref, a.data);
      return { result: "conflict" as const, conflictId };
    }
    // 3) clean write
    const total = Number(inv.data()?.totalAmount) || 0;
    const before = Math.max(Number(inv.data()?.amountPaid) || 0, r2(applied.docs.reduce((s, d) => s + (Number(d.data().amount) || 0), 0)));
    const overpay = inv.exists && total > 0 && before + pay.amount > total + 0.005;
    const meta = { source: i.source, method: pay.method, paymentDate: pay.paymentDate };   // contract 16.9: lets a client name the first contender without reading its payment
    const keyDoc = { paymentUid: uid, invoiceKey: pay.invoiceKey, amount: pay.amount, at: nowIso(), actor: i.actor, ...meta };
    t.create(keyRef, keyDoc);
    if (psRef) t.create(psRef, keyDoc);
    t.create(nearRef, { fp: pay.fp, paymentUid: uid, amount: pay.amount, at: nowIso(), actor: i.actor, ...meta });
    const paidAfter = r2(before + pay.amount);
    const credited = inv.exists && opts.creditInvoice !== false ? Math.max(0, r2(Math.min(paidAfter, total || paidAfter) - before)) : undefined;   // what the invoice really took (it is capped at its total)
    t.create(payRef, { ...pay, ...(credited !== undefined ? { credited } : {}), ...(overpay ? { hasOpenConflict: true } : {}) });
    if (inv.exists && opts.creditInvoice !== false) {
      const paid = paidAfter, isPaid = total > 0 && paid >= total - 0.005;
      t.update(invRef, {
        amountPaid: Math.min(paid, total || paid), arrears: Math.max(0, r2(total - paid)), isPaid,
        status: isPaid ? "paid" : "partial", paidDate: isPaid ? pay.paymentDate : inv.data()?.paidDate ?? null,
        paymentReference: i.reference ?? inv.data()?.paymentReference ?? null,
        ...(i.source === "paystack" && i.reference ? { paystackRefs: admin.firestore.FieldValue.arrayUnion(i.reference) } : {}),
        hasOpenConflict: overpay || inv.data()?.hasOpenConflict === true, lastModified: nowIso(),
      });
    }
    let conflictId: string | undefined;
    if (overpay) {   // payment stays applied but flagged; first = the invoice total, second = the payment that crossed it
      conflictId = `ov_${uid}`;
      const invPay = { uid: `inv-${i.invoiceId}`, amount: total, paymentDate: pay.paymentDate, method: "invoice" } as unknown as PaymentDoc;
      const c: SyncConflict = {
        id: conflictId, kind: "overpay", invoiceKey: pay.invoiceKey, propertyId: i.propertyId, officeId: i.officeId,
        first: contender(invPay, i.actor, "invoice"), second: contender(pay, i.actor, i.source), status: "open", createdAt: nowIso(),
        nag: { count: 0, lastAt: null, level: 0, escalatedAt: null },
      };
      t.set(db.doc(`users/${rootId}/syncConflicts/${conflictId}`), JSON.parse(JSON.stringify(c)));
      for (const to of audience) { const n = notificationSet(db, rootId, `cf_${conflictId}_${to}`, { toUid: to, kind: "conflict", title: "Overpayment needs a decision", body: `${pay.invoiceKey} has been paid more than its total.`, link: `/logs?conflict=${conflictId}`, persistent: true }); t.set(n.ref, n.data); }
    }
    const a = auditEntry(db, rootId, { actor: i.actor, officeId: i.officeId, action: "payment.record", entity: { kind: "payment", id: uid }, summary: `${i.source} payment ${pay.amount} on ${pay.invoiceKey}` });
    t.set(a.ref, a.data);
    return { result: "applied" as const, paymentUid: uid, overpay, conflictId };
  });
}

// ---- invoices: same pattern with invoiceKeys/{sha(invoiceKey)} ------------------------------------------------------
export interface GateInvoiceInput { rootId: string; invoiceId: number; propertyId: number; tenantId: number; billingMonth: string; totalAmount: number; actor: ActorRef; officeId: string; doc: Record<string, unknown> }
export type InvoiceGateResult = { result: "created"; invoiceId: number } | { result: "duplicate"; invoiceId: number } | { result: "conflict"; conflictId: string };

export async function applyInvoice(db: admin.firestore.Firestore, root: Record<string, any>, i: GateInvoiceInput): Promise<InvoiceGateResult> {
  const key = makeInvoiceKey(i.propertyId, i.tenantId, i.billingMonth);
  const keyRef = db.doc(`users/${i.rootId}/invoiceKeys/${invoiceKeyDocId(key)}`);
  const invRef = db.doc(`users/${i.rootId}/invoices/${i.invoiceId}`);
  const office = i.officeId !== HO_OFFICE_ID ? (await db.doc(`users/${i.rootId}/offices/${i.officeId}`).get()).data() : undefined;
  const audience = [...new Set([ownerAuthUid(i.rootId, root), ...(office?.adminUid ? [office.adminUid as string] : [])])];
  return db.runTransaction(async (t) => {
    const k = await t.get(keyRef);
    if (k.exists) {
      const first = k.data()!;
      if (Math.round(Number(first.total) * 100) === Math.round(i.totalAmount * 100)) return { result: "duplicate" as const, invoiceId: Number(first.invoiceId) };
      const conflictId = `ic_${invoiceKeyDocId(key).slice(0, 16)}_${i.invoiceId}`;
      const cRef = db.doc(`users/${i.rootId}/syncConflicts/${conflictId}`);
      if ((await t.get(cRef)).exists) return { result: "conflict" as const, conflictId };
      const mk = (amount: number, actor: ActorRef, payload: Record<string, unknown>): Contender => ({ actor, at: nowIso(), source: "invoice", amount, payload });
      const c: SyncConflict = { id: conflictId, kind: "invoice_amount", invoiceKey: key, propertyId: i.propertyId, officeId: i.officeId, first: mk(Number(first.total), (first.actor ?? i.actor) as ActorRef, { invoiceId: first.invoiceId }), second: mk(i.totalAmount, i.actor, i.doc), status: "open", createdAt: nowIso(), nag: { count: 0, lastAt: null, level: 0, escalatedAt: null } };
      t.set(cRef, JSON.parse(JSON.stringify(c)));
      for (const to of audience) { const n = notificationSet(db, i.rootId, `cf_${conflictId}_${to}`, { toUid: to, kind: "conflict", title: "Invoice conflict needs a decision", body: `Two different invoices were created for ${key}.`, link: `/logs?conflict=${conflictId}`, persistent: true }); t.set(n.ref, n.data); }
      return { result: "conflict" as const, conflictId };
    }
    t.create(keyRef, { invoiceId: i.invoiceId, total: i.totalAmount, at: nowIso(), actor: i.actor });
    t.create(invRef, JSON.parse(JSON.stringify(i.doc)));
    const a = auditEntry(db, i.rootId, { actor: i.actor, officeId: i.officeId, action: "invoice.create", entity: { kind: "invoice", id: String(i.invoiceId) }, summary: `Invoice ${i.invoiceId} for ${key}` });
    t.set(a.ref, a.data);
    return { result: "created" as const, invoiceId: i.invoiceId };
  });
}
