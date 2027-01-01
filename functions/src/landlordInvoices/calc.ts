// Pure money rules for landlord invoices. Integer minor units (KES x 100), no imports.
export type Kind = "goods" | "service" | "third_party";
export type VatMode = "inclusive" | "exclusive" | "exempt" | "none";
export interface Item { description: string; detail: string; qty: number; unitMinor: number; kind?: Kind; vat?: VatMode; payee?: string }
/** Money paid out for an invoice. third_party = passed on for the landlord; supplier = our own cost of goods or labour. */
export interface Payout { id: string; kind: "third_party" | "supplier"; date: string; to: string; method: string; ref: string; amountMinor: number; inputVatMinor: number; etimsRef: string; by: string; at: string; reversed?: string }
export interface Payment { id: string; date: string; method: string; amountMinor: number; ref: string; by: string; at: string; reversed?: string }
export interface Ded { id: string; totalMinor: number; remainingMinor: number; status: "open" | "cleared" | "cancelled"; label: string; flag?: "agency_fee" | "third_party"; createdAt: string }

export const lineMinor = (i: Item): number => Math.round(i.qty * i.unitMinor);
/** One line split into net, VAT and gross. "inclusive": the price already contains VAT, so VAT = gross * rate / (100 + rate). */
export function lineSplit(i: Item, vatPct: number): { netMinor: number; vatMinor: number; grossMinor: number } {
  const a = lineMinor(i);
  if (i.vat === "inclusive") { const v = Math.round((a * vatPct) / (100 + vatPct)); return { netMinor: a - v, vatMinor: v, grossMinor: a }; }
  const v = i.vat === "exclusive" ? Math.round((a * vatPct) / 100) : 0;
  return { netMinor: a, vatMinor: v, grossMinor: a + v };
}
export function totals(items: Item[], vatPct: number): { subtotalMinor: number; vatMinor: number; totalMinor: number; thirdMinor: number } {
  if (!items.some((i) => i.kind)) { // invoices made before line types: VAT on the subtotal, unchanged
    const subtotalMinor = items.reduce((s, i) => s + lineMinor(i), 0), vatMinor = Math.round((subtotalMinor * vatPct) / 100);
    return { subtotalMinor, vatMinor, totalMinor: subtotalMinor + vatMinor, thirdMinor: 0 };
  }
  const t = { subtotalMinor: 0, vatMinor: 0, totalMinor: 0, thirdMinor: 0 };
  for (const i of items) { const l = lineSplit(i, vatPct); t.subtotalMinor += l.netMinor; t.vatMinor += l.vatMinor; t.totalMinor += l.grossMinor; if (i.kind === "third_party") t.thirdMinor += l.grossMinor; }
  return t;
}
export const manualMinor = (p: Payment[]): number => p.filter((x) => !x.reversed).reduce((s, x) => s + x.amountMinor, 0);
export const takenMinor = (deds: Ded[], ids: string[]): number => deds.filter((d) => ids.includes(d.id)).reduce((s, d) => s + d.totalMinor - d.remainingMinor, 0);
export const queuedMinor = (deds: Ded[], ids: string[]): number => deds.filter((d) => ids.includes(d.id) && d.status === "open").reduce((s, d) => s + d.remainingMinor, 0);
/** Never let queued rent deductions collect more than `maxMinor`. What was already taken stays. */
export function capQueued(deds: Ded[], ids: string[], maxMinor: number): Ded[] {
  let room = Math.max(0, maxMinor);
  return deds.map((d) => {
    if (!ids.includes(d.id) || d.status !== "open") return d;
    const taken = d.totalMinor - d.remainingMinor, keep = Math.min(d.remainingMinor, room); room -= keep;
    return { ...d, remainingMinor: keep, totalMinor: taken + keep, status: keep > 0 ? "open" : taken > 0 ? "cleared" : "cancelled" };
  });
}
export function stateOf(status: string, totalMinor: number, paidMinor: number, dueDate: string, today: string): string {
  if (status !== "issued") return status;
  if (paidMinor >= totalMinor) return "paid";
  if (dueDate < today) return "overdue";
  return paidMinor > 0 ? "part_paid" : "unpaid";
}
/** Emails: the internal management account, or agencies on Enterprise / Custom. */
export const emailAllowed = (root: { internal?: unknown; tier?: unknown }): boolean =>
  root.internal === true || ["enterprise", "custom"].includes(String(root.tier ?? "").toLowerCase());

/** Who the money on one invoice belongs to. Money received settles third-party amounts first (held for the payee), then ours. */
export interface Inv { number: string; propertyName: string; landlordName: string; status: string; issuedOn: string; feeType?: string; items: Item[]; vatPct: number; totalMinor: number; vatMinor: number; payments: Payment[]; payouts?: Payout[]; deductedMinor: number; deductedThirdMinor?: number }
export function thirdOf(i: Pick<Inv, "items" | "vatPct" | "totalMinor" | "feeType">): number {
  return i.items.some((x) => x.kind) ? totals(i.items, i.vatPct).thirdMinor : i.feeType === "third_party" ? i.totalMinor : 0;
}
export interface TrailRow { date: string; invoice: string; property: string; from: string; to: string; method: string; ref: string; amountMinor: number; thirdMinor: number; ownNetMinor: number; vatMinor: number; costMinor: number; inputVatMinor: number; etimsRef: string }
/** A slice of one rent payment taken for an invoice, from the landlord ledger. */
export interface RentCut { label: string; amountMinor: number; vatMinor?: number; date: string; ref: string }
/** One month of the money trail. Rent deductions are listed but kept out of income: the landlord statement already counts them. */
export interface Advance { property: string; from: string; date: string; amountMinor: number; ref: string }
export function ledger(invoices: Inv[], month: string, us: string, cuts: RentCut[] = [], advances: Advance[] = []) {
  const rows: TrailRow[] = [];
  let outputVatMinor = 0, owedToPayeesMinor = 0, recoverableMinor = 0;
  for (const i of invoices) {
    if (i.status !== "issued") continue;
    const third = thirdOf(i), own = i.totalMinor - third, ownVat = third === i.totalMinor ? 0 : i.vatMinor;
    const vatOf = (paid: number) => (own > 0 ? Math.round((Math.min(paid, own) * ownVat) / own) : 0);
    const dedThird = i.deductedThirdMinor ?? (third === i.totalMinor ? i.deductedMinor : 0);
    let thirdIn = dedThird, ownIn = i.deductedMinor - dedThird;
    const base = { invoice: i.number, property: i.propertyName };
    for (const p of i.payments.filter((x) => !x.reversed).sort((a, b) => a.at.localeCompare(b.at))) {
      const t = Math.max(0, Math.min(p.amountMinor, third - thirdIn)), o = p.amountMinor - t, v = vatOf(ownIn + o) - vatOf(ownIn);
      thirdIn += t; ownIn += o;
      if (p.date.startsWith(month)) rows.push({ ...base, date: p.date, from: i.landlordName, to: us, method: p.method, ref: p.ref, amountMinor: p.amountMinor, thirdMinor: t, ownNetMinor: o - v, vatMinor: v, costMinor: 0, inputVatMinor: 0, etimsRef: "" });
    }
    for (const c of cuts) {
      const isThird = c.label === `Invoice ${i.number} (third party)`;
      // Before line types, a third-party deduction had no suffix.
      if (!c.date.startsWith(month) || (!isThird && c.label !== `Invoice ${i.number}`)) continue;
      const t = isThird || own === 0 ? c.amountMinor : 0, o = c.amountMinor - t, v = o ? c.vatMinor ?? Math.round((o * ownVat) / own) : 0;
      rows.push({ ...base, date: c.date, from: `${i.landlordName} (from rent)`, to: us, method: "rent_deduction", ref: c.ref, amountMinor: c.amountMinor, thirdMinor: t, ownNetMinor: o - v, vatMinor: v, costMinor: 0, inputVatMinor: 0, etimsRef: "" });
    }
    let paidOut = 0;
    for (const p of (i.payouts ?? []).filter((x) => !x.reversed)) {
      const pass = p.kind === "third_party";
      if (pass) paidOut += p.amountMinor;
      if (p.date.startsWith(month)) rows.push({ ...base, date: p.date, from: us, to: p.to, method: p.method, ref: p.ref, amountMinor: -p.amountMinor, thirdMinor: pass ? -p.amountMinor : 0, ownNetMinor: 0, vatMinor: 0, costMinor: pass ? 0 : p.amountMinor - p.inputVatMinor, inputVatMinor: pass ? 0 : p.inputVatMinor, etimsRef: p.etimsRef });
    }
    owedToPayeesMinor += Math.max(0, thirdIn - paidOut); recoverableMinor += Math.max(0, paidOut - thirdIn);
    if (i.issuedOn.startsWith(month)) outputVatMinor += ownVat;
  }
  const add = (f: (r: TrailRow) => number) => rows.reduce((s, r) => s + f(r), 0);
  for (const a of advances) if (a.date.startsWith(month)) rows.push({ date: a.date, invoice: "-", property: a.property, from: a.from, to: us, method: "advance_received", ref: a.ref, amountMinor: a.amountMinor, thirdMinor: 0, ownNetMinor: 0, vatMinor: 0, costMinor: 0, inputVatMinor: 0, etimsRef: "" });
  const incomeMinor = add((r) => (r.method === "rent_deduction" ? 0 : r.ownNetMinor)), costMinor = add((r) => r.costMinor), inputVatMinor = add((r) => r.inputVatMinor);
  return { rows: rows.sort((a, b) => a.date.localeCompare(b.date)), incomeMinor, costMinor, profitMinor: incomeMinor - costMinor, outputVatMinor, inputVatMinor, netVatMinor: outputVatMinor - inputVatMinor, owedToPayeesMinor, recoverableMinor };
}
