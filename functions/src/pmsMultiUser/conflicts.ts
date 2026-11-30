// pmsResolveConflict (contract 8.3): keep_first | accept_second | modify | keep_both. One transaction per resolution.
//
// REVERSAL REPRESENTATION (a contract gap, stated in DEPLOY_MULTIUSER.md): reversing payment P marks P.status='reversed' and writes a
// reversal record R { reversalOf: P.uid, amount: P.amount (positive), status:'reversed', source:'manual', method:'reversal' }. Both are
// excluded from totals (engines count status === 'applied' only), so the net effect of the reversal is exactly -P.amount. The invoice's
// amountPaid is adjusted in the same transaction.
import * as admin from "firebase-admin";
import { randomUUID } from "crypto";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { BUNDLE_SECRETS } from "../secretsBundle";
import { REGION, plotDb } from "../mychama/config";
import { auditEntry } from "./audit";
import { type Actor, actorRef, canResolveConflict, forbidden, resolveActor } from "./authz";
import { fp as mkFp, nfp as mkNfp } from "./fingerprint";
import { notificationSet, nowIso } from "./notify";
import type { ActorRef, PaymentDoc, SyncConflict } from "./types";

type Kind = "keep_first" | "accept_second" | "modify" | "keep_both";
const r2 = (n: number): number => Math.round(n * 100) / 100;
const REAL_ROLES = new Set(["owner", "manager", "caretaker", "office_admin", "agent", "accountant"]);

function invoiceAfter(inv: Record<string, any>, delta: number): Record<string, unknown> {
  const total = Number(inv.totalAmount) || 0;
  const paid = Math.max(0, r2((Number(inv.amountPaid) || 0) + delta));
  const isPaid = total > 0 && paid >= total - 0.005;
  return { amountPaid: Math.min(paid, total || paid), arrears: Math.max(0, r2(total - paid)), isPaid, status: isPaid ? "paid" : paid > 0 ? "partial" : "unpaid", hasOpenConflict: false, lastModified: nowIso() };
}

export async function resolveConflict(db: admin.firestore.Firestore, a: Actor, req: { conflictId?: string; kind?: string; amount?: number; note?: string }): Promise<{ ok: true }> {
  const kind = req.kind as Kind;
  if (!["keep_first", "accept_second", "modify", "keep_both"].includes(kind)) throw new HttpsError("invalid-argument", "kind");
  const note = String(req.note ?? "").trim();
  if (note.length < 5) throw new HttpsError("invalid-argument", "note must be at least 5 characters");
  if (kind === "modify" && !(Number(req.amount) > 0)) throw new HttpsError("invalid-argument", "amount is required for modify");
  if (!req.conflictId) throw new HttpsError("invalid-argument", "conflictId");
  const root = a.rootId;
  const cRef = db.doc(`users/${root}/syncConflicts/${req.conflictId}`);
  const by: ActorRef = actorRef(a);
  const at = nowIso();
  let resolved: SyncConflict | undefined;

  await db.runTransaction(async (t) => {
    const cs = await t.get(cRef);
    if (!cs.exists) throw new HttpsError("not-found", "Conflict not found.");
    const c = cs.data() as SyncConflict;
    if (!canResolveConflict(a, c.officeId)) throw forbidden();
    if (c.status === "resolved") {
      if (c.resolution?.kind === kind) return;          // re-run of the same decision: nothing to do
      throw new HttpsError("failed-precondition", "already-resolved");
    }
    const firstP = c.first.payload as Record<string, any>, secondP = c.second.payload as Record<string, any>;
    const isPaymentKind = c.kind === "payment_amount" || c.kind === "paystack_vs_manual";
    const writes: Array<() => void> = [];

    const reversePayment = (invRef: admin.firestore.DocumentReference, pay: PaymentDoc | Record<string, any>) => {
      const rid = `rev_${randomUUID()}`;
      writes.push(() => {
        t.update(invRef.collection("payments").doc(String(pay.uid)), { status: "reversed", updatedAt: at, hasOpenConflict: false });
        t.set(invRef.collection("payments").doc(rid), JSON.parse(JSON.stringify({ ...pay, uid: rid, status: "reversed", reversalOf: pay.uid, method: "reversal", source: "manual", notes: `Reversed: ${note}`, createdBy: by, updatedBy: by, updatedAt: at, fp: `rev:${pay.uid}`, nfp: `rev:${pay.uid}`, hasOpenConflict: false })));
      });
    };
    const applyPayment = (invRef: admin.firestore.DocumentReference, p: Record<string, any>, over: Partial<PaymentDoc> = {}) => {
      const uid = String(over.uid ?? p.uid ?? randomUUID());
      const doc = { ...p, ...over, uid, status: "applied", updatedBy: by, updatedAt: at, hasOpenConflict: false };
      const nfp = String(doc.nfp);
      writes.push(() => {
        t.set(invRef.collection("payments").doc(uid), JSON.parse(JSON.stringify(doc)));
        const key = { paymentUid: uid, invoiceKey: doc.invoiceKey, amount: doc.amount, at, actor: by };
        t.set(db.doc(`users/${root}/paymentKeys/${doc.fp}`), key);
        if (doc.source === "paystack" && doc.reference) t.set(db.doc(`users/${root}/paymentKeys/ps_${doc.reference}`), key);
        t.set(db.doc(`users/${root}/paymentNear/${nfp}`), { fp: doc.fp, paymentUid: uid, amount: doc.amount, at, actor: by });   // the near key now names the surviving payment
      });
    };

    if (isPaymentKind) {
      const invId = String(secondP.invoiceId ?? firstP.invoiceId);
      const invRef = db.doc(`users/${root}/invoices/${invId}`);
      const [inv, firstSnap] = await Promise.all([t.get(invRef), t.get(invRef.collection("payments").doc(String(firstP.uid)))]);
      const first = (firstSnap.exists ? firstSnap.data() : firstP) as Record<string, any>;
      let delta = 0;
      if (firstSnap.exists && first.status === "applied" && kind !== "accept_second" && kind !== "modify") writes.push(() => t.update(firstSnap.ref, { hasOpenConflict: false }));   // the first stands: unflag it
      if (kind === "keep_first") { /* second stays held and is dropped */ }
      else if (kind === "accept_second") {
        if (firstSnap.exists && first.status === "applied") { reversePayment(invRef, first); delta -= Number(first.credited ?? first.amount); }
        applyPayment(invRef, secondP); delta += Number(secondP.amount);
      } else if (kind === "modify") {
        const amount = r2(Number(req.amount));
        if (firstSnap.exists && first.status === "applied") { reversePayment(invRef, first); delta -= Number(first.credited ?? first.amount); }
        const base = { ...first };
        const key = String(first.invoiceKey);
        const corrected: Partial<PaymentDoc> = { uid: randomUUID(), amount, source: "manual", method: String(first.method ?? secondP.method ?? "manual"), reference: undefined, notes: `Corrected: ${note}`, createdBy: by, fp: mkFp({ rootId: root, invoiceKey: key, amount, paymentDate: String(first.paymentDate), method: String(first.method ?? "manual"), reference: undefined }), nfp: mkNfp({ rootId: root, invoiceKey: key, paymentDate: String(first.paymentDate) }) };
        applyPayment(invRef, base, corrected); delta += amount;
      } else {   // keep_both: two real payments on the same day
        applyPayment(invRef, secondP); delta += Number(secondP.amount);
      }
      if (inv.exists) writes.push(() => t.update(invRef, invoiceAfter(inv.data()!, delta)));
    } else if (c.kind === "overpay") {
      const invId = String(secondP.invoiceId);
      const invRef = db.doc(`users/${root}/invoices/${invId}`);
      const [inv, secondSnap] = await Promise.all([t.get(invRef), t.get(invRef.collection("payments").doc(String(secondP.uid)))]);
      const second = (secondSnap.exists ? secondSnap.data() : secondP) as Record<string, any>;
      let delta = 0;
      if (kind === "keep_first") { if (secondSnap.exists && second.status === "applied") { reversePayment(invRef, second); delta -= Number(second.credited ?? second.amount); } }
      else if (kind === "modify") {
        const amount = r2(Number(req.amount));
        if (secondSnap.exists && second.status === "applied") { reversePayment(invRef, second); delta -= Number(second.credited ?? second.amount); }
        const key = String(second.invoiceKey);
        applyPayment(invRef, second, { uid: randomUUID(), amount, source: "manual", notes: `Corrected: ${note}`, createdBy: by, fp: mkFp({ rootId: root, invoiceKey: key, amount, paymentDate: String(second.paymentDate), method: String(second.method ?? "manual"), reference: undefined }), nfp: String(second.nfp) });
        delta += amount;
      } else if (secondSnap.exists) writes.push(() => t.update(invRef.collection("payments").doc(String(second.uid)), { hasOpenConflict: false }));   // accepted as is
      if (inv.exists) writes.push(() => t.update(invRef, invoiceAfter(inv.data()!, delta)));
    } else {   // invoice_amount
      const firstRef = db.doc(`users/${root}/invoices/${String(firstP.invoiceId)}`);
      const firstInv = await t.get(firstRef);
      if (kind === "modify") {
        const amount = r2(Number(req.amount));
        if (firstInv.exists) writes.push(() => t.update(firstRef, { totalAmount: amount, ...invoiceAfter({ ...firstInv.data(), totalAmount: amount }, 0) }));
      } else if (kind === "accept_second" || kind === "keep_both") {
        if (kind === "accept_second" && firstInv.exists) {
          if ((Number(firstInv.data()!.amountPaid) || 0) > 0) throw new HttpsError("failed-precondition", "first-invoice-has-payments");   // never void a paid invoice: use keep_both or modify
          writes.push(() => t.update(firstRef, { status: "void", voidedBy: c.id, lastModified: at }));
        }
        writes.push(() => t.create(db.doc(`users/${root}/invoices/${String(secondP.id ?? secondP.invoiceId)}`), JSON.parse(JSON.stringify({ ...secondP, hasOpenConflict: false, lastModified: at }))));
      }
    }
    for (const w of writes) w();
    resolved = { ...c, status: "resolved", resolution: { kind, ...(kind === "modify" ? { amount: r2(Number(req.amount)) } : {}), note, by, at } };
    t.set(cRef, JSON.parse(JSON.stringify(resolved)));
    const au = auditEntry(db, root, { actor: by, officeId: c.officeId, action: "conflict.resolve", entity: { kind: "conflict", id: c.id }, summary: `${c.kind} on ${c.invoiceKey}: ${kind}`, after: { kind, amount: req.amount ?? null } });
    t.set(au.ref, au.data);
    // tell both actors who decided what (people only; Paystack/desk/system have no inbox)
    for (const who of [c.first.actor, c.second.actor]) {
      if (!who || !REAL_ROLES.has(who.role) || who.uid === a.uid) continue;
      const n = notificationSet(db, root, `res_${c.id}_${who.uid}`, { toUid: who.uid, kind: "conflict", title: "A payment conflict was resolved", body: `${c.invoiceKey}: ${kind.replace("_", " ")}. ${note}`.slice(0, 300), link: `/logs?conflict=${c.id}`, persistent: false });
      t.set(n.ref, n.data);
    }
  });

  if (resolved) {   // persistent notifications (instant + nag) are cleared only by the resolution
    const open = await db.collection(`users/${root}/notifications`).where("link", "==", `/logs?conflict=${req.conflictId}`).get();
    const b = db.batch(); let n = 0;
    for (const d of open.docs) if (d.data().persistent === true) { b.update(d.ref, { persistent: false, readAt: at }); n++; }
    if (n) await b.commit();
  }
  return { ok: true };
}

export const pmsResolveConflict = onCall({ region: REGION, memory: "512MiB", timeoutSeconds: 60, maxInstances: 10, cors: true, secrets: BUNDLE_SECRETS },
  async (req): Promise<{ ok: true }> => {
    const db = plotDb();
    const a = await resolveActor(db, req.auth);
    return resolveConflict(db, a, (req.data ?? {}) as { conflictId?: string; kind?: string; amount?: number; note?: string });
  });
