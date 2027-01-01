// Pure money rules for landlord invoices. Integer minor units (KES x 100), no imports.
export interface Item { description: string; detail: string; qty: number; unitMinor: number }
export interface Payment { id: string; date: string; method: string; amountMinor: number; ref: string; by: string; at: string; reversed?: string }
export interface Ded { id: string; totalMinor: number; remainingMinor: number; status: "open" | "cleared" | "cancelled"; label: string; flag?: "agency_fee" | "third_party"; createdAt: string }

export const lineMinor = (i: Item): number => Math.round(i.qty * i.unitMinor);
export function totals(items: Item[], vatPct: number): { subtotalMinor: number; vatMinor: number; totalMinor: number } {
  const subtotalMinor = items.reduce((s, i) => s + lineMinor(i), 0), vatMinor = Math.round((subtotalMinor * vatPct) / 100);
  return { subtotalMinor, vatMinor, totalMinor: subtotalMinor + vatMinor };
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
