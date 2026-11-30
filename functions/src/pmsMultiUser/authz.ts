// Server-side authorization (contract section 4). Role, office and scope come from claims ONLY to find the account;
// the LIVE member doc decides what the caller may do. Nothing in a request body is trusted for role/office/rootId.
import { HttpsError, type CallableRequest } from "firebase-functions/v2/https";
import type * as admin from "firebase-admin";
import { findMemberDoc } from "./claims";
import { HO_OFFICE_ID, type ActorRef, type PmsMember, type PmsRole, type ScopeMode } from "./types";

export interface Actor {
  uid: string; rootId: string; role: PmsRole; officeId: string; scope: ScopeMode;
  member: PmsMember | null;
  root: Record<string, any>;
}
type Auth = NonNullable<CallableRequest<unknown>["auth"]>;

export const forbidden = (msg = "forbidden-role"): HttpsError => new HttpsError("permission-denied", "forbidden-role", { reason: msg });
export const actorRef = (a: Actor): ActorRef => ({ uid: a.uid, role: a.role, officeId: a.officeId });

export async function resolveActor(db: admin.firestore.Firestore, auth: Auth | undefined): Promise<Actor> {
  if (!auth) throw new HttpsError("unauthenticated", "Please sign in.");
  const claim = auth.token as Record<string, unknown>;

  // 1) owner: the legacy claim, set only by agentSyncClaims
  if (claim.role === "landlord" && typeof claim.agentId === "string" && claim.agentId) {
    const root = await db.doc(`users/${claim.agentId}`).get();
    if (root.exists) return { uid: auth.uid, rootId: claim.agentId, role: "owner", officeId: HO_OFFICE_ID, scope: "account", member: null, root: root.data() ?? {} };
  }
  // 2) member: found by uid; the live doc is the authority, never the claim
  const found = await findMemberDoc(db, auth.uid);
  if (found && found.member.status !== "removed") {
    const m = found.member;
    if (m.status !== "active") throw new HttpsError("permission-denied", "forbidden-role", { reason: `member-${m.status}` });
    const root = await db.doc(`users/${m.rootId}`).get();
    if (!root.exists) throw new HttpsError("permission-denied", "forbidden-role", { reason: "no-account" });
    return { uid: auth.uid, rootId: m.rootId, role: m.role, officeId: m.officeId, scope: m.scope, member: m, root: root.data() ?? {} };
  }
  // 3) legacy owner without claims yet (same mapping as the rules / pmsAccountingBilling)
  const byAuth = await db.collection("users").where("firebaseAuthUid", "==", auth.uid).limit(1).get();
  const rootSnap = !byAuth.empty ? byAuth.docs[0] : await db.doc(`users/${auth.uid}`).get();
  if (rootSnap.exists && !rootSnap.data()?.memberOf && rootSnap.data()?.creationType !== "member") return { uid: auth.uid, rootId: rootSnap.id, role: "owner", officeId: HO_OFFICE_ID, scope: "account", member: null, root: rootSnap.data() ?? {} };
  throw new HttpsError("permission-denied", "No account found for this sign-in.");
}

export function requireRole(a: Actor, ...roles: PmsRole[]): void { if (!roles.includes(a.role)) throw forbidden(); }

/** Section 4 "Staff: add / suspend / remove member". */
export function canManageMember(a: Actor, target: { role: Exclude<PmsRole, "owner">; officeId: string }): boolean {
  switch (a.role) {
    case "owner": return true;
    case "manager": return target.role === "caretaker";
    case "office_admin": return target.role === "agent" && target.officeId === a.officeId;
    default: return false;
  }
}
/** Roles that may allocate ids per kind (they are the roles that can create that entity). */
export function canLease(a: Actor, kind: "property" | "unit" | "tenant" | "invoice"): boolean {
  if (a.role === "owner" || a.role === "manager" || a.role === "office_admin") return true;
  return a.role === "agent" && (kind === "tenant" || kind === "invoice");
}
/** Conflict resolution: owner, or the office_admin of the conflict's office. */
export const canResolveConflict = (a: Actor, officeId: string): boolean => a.role === "owner" || (a.role === "office_admin" && a.officeId === officeId);
/** Move-out confirm: owner, manager, office_admin (own office). */
export const canDecideMoveOut = (a: Actor, officeId: string): boolean => a.role === "owner" || a.role === "manager" || (a.role === "office_admin" && a.officeId === officeId);
/** Assign agents to properties: owner (HO) and office_admin (own office). */
export const canAssign = (a: Actor, propertyOfficeId: string): boolean => a.role === "owner" || (a.role === "office_admin" && a.officeId === propertyOfficeId);

export function str(v: unknown, field: string, max = 200): string {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s || s.length > max) throw new HttpsError("invalid-argument", `${field} is required`);
  return s;
}
