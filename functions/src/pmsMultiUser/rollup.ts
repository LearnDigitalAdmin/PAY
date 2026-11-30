// Pure rollup maths (no Firestore) so it is unit-tested. jobs.ts loads the data and writes the results.
import { HO_OFFICE_ID, type Rollup } from "./types";

export interface RProperty { id: number; officeId: string; assignedAgentUids: string[]; commissionRate: number; units: number }
export interface RTenant { propertyId: number; isActive: boolean }
export interface RInvoice { id: number; propertyId: number; billingMonth: string; totalAmount: number; amountPaid: number; dueDate?: string | null; isPaid: boolean }
export interface RTxn { invoiceId: number; billingMonth: string; collectionCost: number; status: string }
export interface RExpense { month: string; amount: number; category: string; propertyId?: number | null; officeId?: string | null; uid: string }
export interface RConflict { officeId: string; propertyId?: number }
export interface RInput { period: string; today: string; properties: RProperty[]; tenants: RTenant[]; invoices: RInvoice[]; txns: RTxn[]; expenses: RExpense[]; conflicts: RConflict[]; agentUids: string[]; agentOffice?: Record<string, string>; offices: string[]; isAgency: boolean }

const r2 = (n: number): number => Math.round(n * 100) / 100;
const empty = (period: string, kind: "office" | "agent", id: string): Rollup => ({
  period, subjectKind: kind, subjectId: id, properties: 0, units: 0, occupiedUnits: 0, tenants: 0, invoiced: 0, collected: 0, arrears: 0,
  arrearsAgeing: { d0_30: 0, d31_60: 0, d61_90: 0, d90p: 0 }, collectionRate: 0, commissionNet: 0, collectionCost: 0, salaryCost: 0, expenses: 0, profit: 0, openConflicts: 0, generatedAt: "",
});
const monthEnd = (period: string): string => { const [y, m] = period.split("-").map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
const days = (a: string, b: string): number => Math.floor((Date.parse(b) - Date.parse(a)) / 86_400_000);

export function computeRollups(i: RInput, generatedAt: string): { offices: Rollup[]; agents: Rollup[] } {
  const asOf = i.today < monthEnd(i.period) ? i.today : monthEnd(i.period);
  const offices = new Map<string, Rollup>(), agents = new Map<string, Rollup>();
  const off = (id: string) => { if (!offices.has(id)) offices.set(id, empty(i.period, "office", id)); return offices.get(id)!; };
  const agt = (id: string) => { if (!agents.has(id)) agents.set(id, empty(i.period, "agent", id)); return agents.get(id)!; };
  for (const o of [HO_OFFICE_ID, ...i.offices]) off(o);
  for (const u of i.agentUids) agt(u);
  for (const [u, o] of Object.entries(i.agentOffice ?? {})) if (agents.has(u)) agents.get(u)!.officeId = o;
  const prop = new Map(i.properties.map((p) => [p.id, p]));
  const subjectsOf = (propertyId: number | null | undefined, officeHint?: string | null): Rollup[] => {
    const p = propertyId != null ? prop.get(Number(propertyId)) : undefined;
    const o = off(p?.officeId || officeHint || HO_OFFICE_ID);
    return [o, ...(p?.assignedAgentUids ?? []).map(agt)];
  };
  const inv = new Map(i.invoices.map((x) => [x.id, x]));
  const gross = new Map<Rollup, number>();

  for (const p of i.properties) {
    const occ = i.tenants.filter((t) => t.propertyId === p.id && t.isActive).length;
    for (const s of subjectsOf(p.id)) { s.properties += 1; s.units += p.units; s.occupiedUnits += Math.min(occ, p.units || occ); s.tenants += occ; }
  }
  for (const v of i.invoices) {
    const paid = Math.min(v.amountPaid, v.totalAmount);
    if (v.billingMonth === i.period) {
      const p = prop.get(v.propertyId);
      for (const s of subjectsOf(v.propertyId)) { s.invoiced += v.totalAmount; s.collected += v.amountPaid; gross.set(s, (gross.get(s) ?? 0) + (v.amountPaid * (p?.commissionRate ?? 0)) / 100); }
    }
    const owed = v.totalAmount - paid;
    if (!v.isPaid && owed > 0.005 && v.billingMonth <= i.period) {
      const age = v.dueDate ? Math.max(0, days(v.dueDate, asOf)) : 0;
      const key = age <= 30 ? "d0_30" : age <= 60 ? "d31_60" : age <= 90 ? "d61_90" : "d90p";
      for (const s of subjectsOf(v.propertyId)) { s.arrears += owed; s.arrearsAgeing[key] += owed; }
    }
  }
  for (const t of i.txns) {
    if (t.status !== "success" || t.billingMonth !== i.period) continue;
    const v = inv.get(t.invoiceId);
    for (const s of subjectsOf(v?.propertyId)) s.collectionCost += t.collectionCost;
  }
  for (const e of i.expenses) {
    if (e.month !== i.period) continue;
    if (e.category === "salary") {
      const m = /^salary:([^:]+):/.exec(e.uid);
      off(e.officeId || HO_OFFICE_ID).salaryCost += e.amount;
      if (m && agents.has(m[1])) agents.get(m[1])!.salaryCost += e.amount;
    } else for (const s of subjectsOf(e.propertyId ?? null, e.officeId)) s.expenses += e.amount;
  }
  for (const c of i.conflicts) for (const s of subjectsOf(c.propertyId ?? null, c.officeId)) s.openConflicts += 1;

  for (const s of [...offices.values(), ...agents.values()]) {
    s.commissionNet = i.isAgency ? (gross.get(s) ?? 0) - s.collectionCost : 0;   // an agency's collection cost comes out of its commission; a landlord has no commission
    s.collectionRate = s.invoiced > 0 ? Math.min(1, s.collected / s.invoiced) : 0;
    s.profit = s.commissionNet - s.salaryCost - s.expenses;
    for (const k of ["invoiced", "collected", "arrears", "commissionNet", "collectionCost", "salaryCost", "expenses", "profit"] as const) s[k] = r2(s[k]);
    for (const k of Object.keys(s.arrearsAgeing) as Array<keyof Rollup["arrearsAgeing"]>) s.arrearsAgeing[k] = r2(s.arrearsAgeing[k]);
    s.collectionRate = Math.round(s.collectionRate * 10000) / 10000;
    s.generatedAt = generatedAt;
  }
  return { offices: [...offices.values()], agents: [...agents.values()] };
}
