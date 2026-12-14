// Landlord cut engine. Pure, integer minor units (KES x 100), no imports. Used by the rent charge (to size the split) and by the
// payment-success hook (to commit what was really taken). Order: commission first, then pre-agreed deductions oldest-first, each
// capped by what is left of the rent, so a deduction that does not fit is CARRIED OVER to the next payment (never lost, never negative).
export interface Deduction { id: string; label: string; totalMinor: number; remainingMinor: number; createdAt: string; status: "open" | "cleared" | "cancelled" }
export interface CutPlan {
  rentMinor: number; commissionPct: number; commissionMinor: number;
  applied: { id: string; label: string; amountMinor: number }[];
  deductionsMinor: number; landlordMinor: number; carriedMinor: number;
}
export const commissionMinorOf = (rentMinor: number, pct: number): number =>
  Math.min(rentMinor, Math.max(0, Math.round((rentMinor * Math.min(50, Math.max(0, pct))) / 100)));

export function planCut(rentMinor: number, commissionPct: number, deductions: readonly Deduction[]): CutPlan {
  const commissionMinor = commissionMinorOf(rentMinor, commissionPct);
  let room = rentMinor - commissionMinor;
  const applied: CutPlan["applied"] = [];
  const open = [...deductions].filter((d) => d.status === "open" && d.remainingMinor > 0).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const d of open) {
    if (room <= 0) break;
    const take = Math.min(room, d.remainingMinor);
    applied.push({ id: d.id, label: d.label, amountMinor: take }); room -= take;
  }
  const deductionsMinor = applied.reduce((s, a) => s + a.amountMinor, 0);
  const carriedMinor = open.reduce((s, d) => s + d.remainingMinor, 0) - deductionsMinor;
  return { rentMinor, commissionPct, commissionMinor, applied, deductionsMinor, landlordMinor: rentMinor - commissionMinor - deductionsMinor, carriedMinor };
}

/** Commit a plan to the deduction list: subtract what was taken (clamped to what is still owed), clear finished ones. */
export function commitCut(deductions: readonly Deduction[], applied: CutPlan["applied"]): { deductions: Deduction[]; takenMinor: number } {
  let taken = 0;
  const out = deductions.map((d) => {
    const a = applied.find((x) => x.id === d.id); if (!a || d.status !== "open") return { ...d };
    const t = Math.min(a.amountMinor, d.remainingMinor); taken += t;
    const remainingMinor = d.remainingMinor - t;
    return { ...d, remainingMinor, status: remainingMinor <= 0 ? ("cleared" as const) : d.status };
  });
  return { deductions: out, takenMinor: taken };
}
