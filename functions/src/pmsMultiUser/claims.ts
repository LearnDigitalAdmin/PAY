// Custom claims (contract 3.3). Owner keeps {role:'landlord', agentId} and gains pmsRole/officeId/scope/permVer.
import * as admin from "firebase-admin";
import { HO_OFFICE_ID, ROLE_COLLECTION, type MemberCollection, type PmsClaims, type PmsMember } from "./types";

export const CLAIM_KEYS = ["role", "agentId", "pmsRole", "officeId", "scope", "permVer"] as const;
export const MEMBER_COLLECTIONS: MemberCollection[] = ["pms_staff", "pms_officers", "pms_agents"];

export const ownerClaims = (rootId: string, permVer: number): PmsClaims =>
  ({ role: "landlord", agentId: rootId, pmsRole: "owner", officeId: HO_OFFICE_ID, scope: "account", permVer });
export const memberClaims = (m: Pick<PmsMember, "rootId" | "role" | "officeId" | "scope" | "permVer">): PmsClaims =>
  ({ role: "member", agentId: m.rootId, pmsRole: m.role, officeId: m.officeId, scope: m.scope, permVer: m.permVer });

export const sameClaims = (a: Record<string, unknown>, b: PmsClaims): boolean => CLAIM_KEYS.every((k) => a[k] === (b as unknown as Record<string, unknown>)[k]);

/** Merge into whatever other claims the user already has. Returns true when something changed. */
export async function writeClaims(authUid: string, claims: PmsClaims): Promise<boolean> {
  const user = await admin.auth().getUser(authUid);
  const existing = (user.customClaims || {}) as Record<string, unknown>;
  if (sameClaims(existing, claims)) return false;
  await admin.auth().setCustomUserClaims(authUid, { ...existing, ...claims });
  return true;
}

/** Removal: drop only our keys (other products' claims stay), then kill live sessions. Never throws when the Auth user is gone. */
export async function clearClaims(authUid: string): Promise<void> {
  try {
    const user = await admin.auth().getUser(authUid);
    const keep = { ...((user.customClaims || {}) as Record<string, unknown>) };
    for (const k of CLAIM_KEYS) delete keep[k];
    await admin.auth().setCustomUserClaims(authUid, keep);
    await admin.auth().revokeRefreshTokens(authUid);
  } catch (e: any) {
    if (e?.code !== "auth/user-not-found") throw e;
  }
}

/** permVer bump: the member doc is the source, claims are rewritten, old tokens die. */
export async function bumpMember(db: admin.firestore.Firestore, collection: MemberCollection, m: PmsMember, patch: Partial<PmsMember> = {}): Promise<PmsMember> {
  const next: PmsMember = { ...m, ...patch, permVer: (m.permVer ?? 0) + 1, updatedAt: new Date().toISOString() };
  await db.doc(`${collection}/${m.uid}`).set(next);
  if (next.status === "active" || next.status === "invited") await writeClaims(m.uid, memberClaims(next));
  await admin.auth().revokeRefreshTokens(m.uid);
  return next;
}

export async function findMemberDoc(db: admin.firestore.Firestore, uid: string): Promise<{ member: PmsMember; collection: MemberCollection } | null> {
  const snaps = await Promise.all(MEMBER_COLLECTIONS.map((c) => db.doc(`${c}/${uid}`).get()));
  for (let i = 0; i < snaps.length; i++) if (snaps[i].exists) return { member: snaps[i].data() as PmsMember, collection: MEMBER_COLLECTIONS[i] };
  return null;
}

export const collectionOf = (role: PmsMember["role"]): MemberCollection => ROLE_COLLECTION[role] as MemberCollection;

/**
 * Refresh for any signed-in member: re-read the member doc, activate a first-time invite, rewrite the claims.
 * Returns null when the uid is not a member (the caller then tries the owner path).
 */
export async function refreshMemberClaims(db: admin.firestore.Firestore, uid: string): Promise<{ rootId: string; permVer: number; changed: boolean; member: PmsMember } | null> {
  const found = await findMemberDoc(db, uid);
  if (!found) return null;
  let m = found.member;
  if (m.status === "suspended" || m.status === "removed") {
    await clearClaims(uid);
    return { rootId: m.rootId, permVer: m.permVer, changed: true, member: m };
  }
  if (m.status === "invited") {
    m = { ...m, status: "active", updatedAt: new Date().toISOString() };
    await db.doc(`${found.collection}/${uid}`).set(m);
  }
  const changed = await writeClaims(uid, memberClaims(m));
  return { rootId: m.rootId, permVer: m.permVer, changed, member: m };
}

export async function ownerPermVer(db: admin.firestore.Firestore, rootId: string): Promise<number> {
  const v = (await db.doc(`users/${rootId}`).get()).data()?.permVer;
  return typeof v === "number" ? v : 0;
}
