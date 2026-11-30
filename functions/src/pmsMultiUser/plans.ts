// Contract section 3.2 — mirror of PLAN_MATRIX (AI1 owns the client copy in src/types/multiuser.ts).
import { HttpsError } from "firebase-functions/v2/https";
import type { PlanId, PmsRole } from "./types";

export interface PlanLimits { staff: number; agency: boolean; offices: number; agents: number; accountants: number }
export const PLAN_MATRIX: Record<Exclude<PlanId, "custom">, PlanLimits> = {
  free:       { staff: 0,  agency: false, offices: 0, agents: 0,  accountants: 0 },
  low:        { staff: 0,  agency: false, offices: 0, agents: 0,  accountants: 0 },
  solo:       { staff: 0,  agency: false, offices: 0, agents: 0,  accountants: 0 },
  business:   { staff: 3,  agency: false, offices: 0, agents: 0,  accountants: 0 },
  pro:        { staff: 10, agency: true,  offices: 1, agents: 10, accountants: 0 },
  enterprise: { staff: 25, agency: true,  offices: 3, agents: 50, accountants: 2 },
};

export interface Entitlements { maxStaff?: number; maxOffices?: number; maxAgents?: number; maxAccountants?: number }
export interface MemberCounts { staff: number; officeAdmins: number; agents: number; accountants: number; offices: number }
export const ZERO_COUNTS: MemberCounts = { staff: 0, officeAdmins: 0, agents: 0, accountants: 0, offices: 0 };

const n = (v: unknown, d: number): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : d);

/** `custom` reads users/{rootId}.entitlements (server-written); missing fields fall back to enterprise numbers. */
export function limitsFor(tier: unknown, entitlements?: Entitlements | null): PlanLimits {
  const t = String(tier ?? "free").toLowerCase();
  if (t === "custom") {
    const e = PLAN_MATRIX.enterprise;
    const x = entitlements ?? {};
    return { staff: n(x.maxStaff, e.staff), agency: true, offices: n(x.maxOffices, e.offices), agents: n(x.maxAgents, e.agents), accountants: n(x.maxAccountants, e.accountants) };
  }
  return (PLAN_MATRIX as Record<string, PlanLimits>)[t] ?? PLAN_MATRIX.free;
}

export const planAllowsAgency = (tier: unknown, ent?: Entitlements | null): boolean => limitsFor(tier, ent).agency;

type Counted = "staff" | "officeAdmins" | "agents" | "accountants" | "offices";
export const counterFor = (role: Exclude<PmsRole, "owner">): Counted =>
  role === "agent" ? "agents" : role === "accountant" ? "accountants" : role === "office_admin" ? "officeAdmins" : "staff";

/** Throws HttpsError('resource-exhausted','plan-limit',{limit,have}) when adding one more would exceed the plan. */
export function assertRoomFor(kind: Counted, tier: unknown, ent: Entitlements | null | undefined, counts: MemberCounts): void {
  const l = limitsFor(tier, ent);
  const limit = kind === "staff" ? l.staff : kind === "agents" ? l.agents : kind === "accountants" ? l.accountants : kind === "offices" ? l.offices : l.offices; // office admins are bounded by offices
  const have = counts[kind] ?? 0;
  if (have + 1 > limit) throw new HttpsError("resource-exhausted", "plan-limit", { limit, have });
}
