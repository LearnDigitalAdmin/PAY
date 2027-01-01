// Deductions from rent the agency itself holds (cash, bank, Lipa Mos Mos). STK rent is handled by onLandlordRentPaid.
import * as admin from "firebase-admin";
import { onDocumentWritten } from "firebase-functions/v2/firestore";
import { plotDb, REGION } from "../mychama/config";
import { nowIso } from "../pmsMultiUser/notify";
import { commitCut, planCut, type CutPlan, type Deduction } from "./deductions";

type Rec = Record<string, any>;
type Db = admin.firestore.Firestore;
const LEDGER = "pmsLandlordLedger";
const ledgerId = (rootId: string, reference: string): string => `M_${rootId}_${reference}`.replace(/\//g, "-").slice(0, 400);

/** Idempotent per reference. Only for collect-and-remit agreements: a direct-pay landlord may already have the cash. */
export async function applyHeldRent(db: Db, p: { rootId: string; invoiceId: string; reference: string; amountMinor: number }): Promise<void> {
  if (!(p.amountMinor > 0)) return;
  const inv = (await db.doc(`users/${p.rootId}/invoices/${p.invoiceId}`).get()).data();
  if (!inv || inv.propertyId === undefined || inv.propertyId === null) return;
  const key = `${p.rootId}_${inv.propertyId}`, rref = db.doc(`pmsLandlords/${key}`), lref = db.doc(`${LEDGER}/${ledgerId(p.rootId, p.reference)}`);
  await db.runTransaction(async (t) => {
    const [l, rs] = await Promise.all([t.get(lref), t.get(rref)]); const r = rs.data();
    if (l.exists || !r || r.status !== "active" || r.mode !== "legacy") return;
    const held: Record<string, number> = {};
    for (const v of Object.values((r.reservations ?? {}) as Rec)) if (Date.now() - Number(v.at) < 30 * 60_000) for (const x of v.applied) held[x.id] = (held[x.id] ?? 0) + x.amountMinor;
    const deds: Deduction[] = r.deductions ?? [];
    const rent = Math.round((Number(inv.rentAmount) || 0) * 100);
    const plan = planCut(p.amountMinor, Number(r.commissionPct) || 0, deds.map((x) => ({ ...x, remainingMinor: Math.max(0, x.remainingMinor - (held[x.id] ?? 0)) })), rent > 0 ? Math.min(p.amountMinor, rent) : p.amountMinor);
    const { deductions, takenMinor } = commitCut(deds, plan.applied);
    if (takenMinor) t.update(rref, { deductions, updatedAt: nowIso() });
    const net = p.amountMinor - plan.commissionMinor - takenMinor;
    t.set(lref, { reference: p.reference, key, rootId: p.rootId, propertyId: String(inv.propertyId), mode: "manual", rentMinor: p.amountMinor, commissionMinor: plan.commissionMinor, deductionsMinor: takenMinor,
      landlordMinor: net, applied: plan.applied, collectionCostMinor: 0, agencyNetMinor: plan.commissionMinor + takenMinor, balanced: true, status: "agency_held",
      billingMonth: String(inv.billingMonth || nowIso().slice(0, 7)), createdAt: nowIso() });
  });
}

/** Puts back what a reversed payment had deducted. The ledger row stays, emptied, as the record. */
async function reverseHeldRent(db: Db, rootId: string, reference: string): Promise<void> {
  const lref = db.doc(`${LEDGER}/${ledgerId(rootId, reference)}`);
  await db.runTransaction(async (t) => {
    const l = (await t.get(lref)).data(); if (!l || l.status !== "agency_held") return;   // already remitted: settle by hand
    const rref = db.doc(`pmsLandlords/${l.key}`), r = (await t.get(rref)).data();
    const back = (d: Deduction): Deduction => {
      const a = (l.applied as CutPlan["applied"]).find((x) => x.id === d.id);
      return a && d.status !== "cancelled" ? { ...d, remainingMinor: Math.min(d.totalMinor, d.remainingMinor + a.amountMinor), status: "open" } : d;
    };
    if (r) t.update(rref, { deductions: (r.deductions ?? []).map(back), updatedAt: nowIso() });
    t.update(lref, { status: "reversed", applied: [], deductionsMinor: 0, commissionMinor: 0, landlordMinor: 0, agencyNetMinor: 0, rentMinor: 0, reversedAt: nowIso() });
  });
}

export const pmsLandlordManualRent = onDocumentWritten({ region: REGION, document: "users/{uid}/invoices/{invId}/payments/{payId}", maxInstances: 5 }, async (event) => {
  const before = event.data?.before.data(), after = event.data?.after.data();
  const { uid, invId, payId } = event.params, db = plotDb(), reference = `${invId}_${payId}`;
  const live = (x?: Rec): boolean => !!x && (x.status ?? "applied") === "applied" && !x.reversalOf && x.deleted !== true;
  if (live(before) && !live(after)) return reverseHeldRent(db, uid, reference);
  if (live(before) || !live(after)) return;
  if (after!.source === "paystack") return;
  // Old records re-uploaded by a sync must not be charged now.
  if (!(Date.parse(after!.paymentDate) > Date.now() - 35 * 86400e3)) return;
  const inv = (await db.doc(`users/${uid}/invoices/${invId}`).get()).data();
  const refs: unknown[] = [...(inv?.paystackRefs ?? []), inv?.paymentReference].filter(Boolean);
  if (after!.reference && refs.includes(after!.reference)) return;
  await applyHeldRent(db, { rootId: uid, invoiceId: invId, reference, amountMinor: Math.round(Number(after!.amount) * 100) });
});
