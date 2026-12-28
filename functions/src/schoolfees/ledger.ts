// MIRROR of Register functions/src/fees/ledger.ts. Keep both in sync.
/**
 * Part-payments. A student owes several items (term fees, a trip, a carried-over balance). A payment is applied by the school's priority (`rank`), then to the oldest
 * due item first; anything beyond what is owed is kept as a credit on the account, never lost.
 * Amounts are integer cents. Pure and deterministic, so the same payment always produces the same allocation.
 */
export interface OwedItem { id: string; dueAt: number; balanceMinor: number; rank?: number }
export interface Allocation { itemId: string; appliedMinor: number; remainingMinor: number }
export interface AllocationResult { allocations: Allocation[]; creditMinor: number; totalAppliedMinor: number }

export function allocatePayment(items: OwedItem[], paymentMinor: number): AllocationResult {
  if (!Number.isSafeInteger(paymentMinor) || paymentMinor <= 0) throw new Error("Payment must be a positive whole number of cents.");
  const open = items.filter(i => i.balanceMinor > 0).sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0) || a.dueAt - b.dueAt || (a.id < b.id ? -1 : 1));
  let left = paymentMinor;
  const allocations: Allocation[] = [];
  for (const it of open) {
    if (left <= 0) break;
    const applied = Math.min(left, it.balanceMinor);
    allocations.push({ itemId: it.id, appliedMinor: applied, remainingMinor: it.balanceMinor - applied });
    left -= applied;
  }
  return { allocations, creditMinor: left, totalAppliedMinor: paymentMinor - left };
}

export const totalOwedMinor = (items: OwedItem[]): number => items.reduce((n, i) => n + Math.max(0, i.balanceMinor), 0);
