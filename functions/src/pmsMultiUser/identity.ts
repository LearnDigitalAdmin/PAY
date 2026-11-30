// pmsFindExistingUser + the rules for linking people that already exist on Samuhia (contract section 9).
import * as admin from "firebase-admin";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { REGION, maskPhone, normalizeKePhone, plotDb } from "../mychama/config";
import { findExistingAccounts, maskEmail, normalizeEmailKey, normalizeIdKey } from "../identity/trialGuard";
import { resolveActor } from "./authz";
import { findMemberDoc } from "./claims";

export type Kind = "pms_owner" | "tenant" | "operator" | "chama" | "register" | "other";
export interface MaskedMatch { uid: string; nameMasked: string; phoneMasked: string; emailMasked: string; kinds: Kind[]; ownsPmsAccount: boolean; memberOfRootId: string | null }
export interface ResolvedMatch extends MaskedMatch { authUid: string; data: Record<string, any> }

export const maskName = (n?: unknown): string => String(n ?? "").trim().split(/\s+/).filter(Boolean).map((w) => `${w[0]}${"*".repeat(Math.max(2, Math.min(w.length - 1, 5)))}`).join(" ");

/** Windowed counter in Firestore: `limit` calls per `windowSec` per key. Throws resource-exhausted when exceeded. */
export async function rateLimit(db: admin.firestore.Firestore, key: string, limit: number, windowSec = 60): Promise<void> {
  const bucket = Math.floor(Date.now() / 1000 / windowSec);
  const ref = db.doc(`rateLimits/${key}_${bucket}`);
  const n = await db.runTransaction(async (t) => {
    const c = (Number((await t.get(ref)).data()?.n) || 0) + 1;
    t.set(ref, { n: c, expiresAt: admin.firestore.Timestamp.fromMillis((bucket + 2) * windowSec * 1000) });
    return c;
  });
  if (n > limit) throw new HttpsError("resource-exhausted", "rate-limited", { retryAfterSec: windowSec });
}

/**
 * Does this users/{uid} doc own a PMS account? A plain free account made for another product (or as somebody's team member)
 * does not; a paid/trial/subscribed account, one with a payout account or landlord code, or one with any property does.
 */
export async function ownsPms(db: admin.firestore.Firestore, uid: string, d: Record<string, any>): Promise<boolean> {
  if (d.memberOf || d.creationType === "member") return false;
  if (d.type === "paid" || d.isTrial === true || d.landlordCode || d.paymentInfo || String(d.tier ?? "free").toLowerCase() !== "free") return true;
  return !(await db.collection(`users/${uid}/properties`).limit(1).get()).empty;
}

/** All users docs matching the ID, phone or e-mail, with what each person already is on Samuhia. */
export async function resolveMatches(db: admin.firestore.Firestore, q: { email?: string; nationalId?: string; phone?: string }): Promise<ResolvedMatch[]> {
  if (!normalizeIdKey(q.nationalId) && !q.phone && !normalizeEmailKey(q.email)) return [];
  const accounts = await findExistingAccounts(db, { idNumber: q.nationalId, phone: q.phone, email: q.email });
  const out: ResolvedMatch[] = [];
  for (const a of accounts) {
    const authUid = a.firebaseAuthUid || a.uid;
    const [found, operator] = await Promise.all([findMemberDoc(db, authUid), db.doc(`agents/${a.uid}`).get()]);
    const data = a.data;
    const ownsPmsAccount = await ownsPms(db, a.uid, data);
    const kinds: Kind[] = [];
    if (ownsPmsAccount) kinds.push("pms_owner");
    if (operator.exists) kinds.push("operator");
    if (!kinds.length) kinds.push("other");
    out.push({
      uid: a.uid, authUid, nameMasked: maskName(a.name), phoneMasked: a.phone ? maskPhone(normalizeKePhone(String(a.phone))) : "", emailMasked: maskEmail(a.email),
      kinds, ownsPmsAccount, memberOfRootId: found && found.member.status !== "removed" ? found.member.rootId : null, data,
    });
  }
  return out;
}
export const toMasked = (m: ResolvedMatch): MaskedMatch => ({ uid: m.uid, nameMasked: m.nameMasked, phoneMasked: m.phoneMasked, emailMasked: m.emailMasked, kinds: m.kinds, ownsPmsAccount: m.ownsPmsAccount, memberOfRootId: m.memberOfRootId });

export const pmsFindExistingUser = onCall({ region: REGION, memory: "256MiB", timeoutSeconds: 30, maxInstances: 10, cors: true },
  async (req): Promise<{ matches: MaskedMatch[] }> => {
    const db = plotDb();
    const a = await resolveActor(db, req.auth);
    if (!["owner", "manager", "office_admin"].includes(a.role)) throw new HttpsError("permission-denied", "forbidden-role");
    await rateLimit(db, `pmsFind_${a.uid}`, 20, 60);
    const d = (req.data ?? {}) as { email?: unknown; nationalId?: unknown; phone?: unknown };
    const q = { email: typeof d.email === "string" ? d.email : undefined, nationalId: typeof d.nationalId === "string" ? d.nationalId : undefined, phone: typeof d.phone === "string" ? d.phone : undefined };
    if (!q.email && !q.nationalId && !q.phone) throw new HttpsError("invalid-argument", "Give an email, national ID or phone.");
    return { matches: (await resolveMatches(db, q)).map(toMasked) };
  });

/** The link-existing rules. Throws owns-pms-account / already-member-elsewhere; returns the match when it is linkable. */
export function assertLinkable(m: ResolvedMatch, rootId: string): void {
  if (m.ownsPmsAccount) throw new HttpsError("failed-precondition", "owns-pms-account");
  if (m.memberOfRootId && m.memberOfRootId !== rootId) throw new HttpsError("failed-precondition", "already-member-elsewhere");
  if (m.memberOfRootId === rootId) throw new HttpsError("already-exists", "already-member");
}
