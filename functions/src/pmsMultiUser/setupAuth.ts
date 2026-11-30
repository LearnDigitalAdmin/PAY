// setupAccount used to check `request.auth` and nothing else: any signed-in user could point any landlord's payouts at their own bank
// account. This decides WHO may set up payout details for the target. Pure of Paystack; called before any outbound request.
import { HttpsError, type CallableRequest } from "firebase-functions/v2/https";
import type * as admin from "firebase-admin";
import { resolveActor } from "./authz";

type Auth = NonNullable<CallableRequest<unknown>["auth"]>;
export type SetupKind = "operator" | "owner" | "office";

export async function authorizeSetupAccount(db: admin.firestore.Firestore, auth: Auth, t: { userId: string; pId?: unknown; officeId?: unknown }): Promise<SetupKind> {
  const deny = (): HttpsError => new HttpsError("permission-denied", "You can only set up payout details for your own account.");
  const userId = String(t.userId);
  const claim = auth.token as Record<string, unknown>;

  if (t.pId) {   // operator / desk agent record `agents/{userId}`: only that agent
    if (auth.uid === userId) return "operator";
    const a = (await db.doc(`agents/${userId}`).get()).data();
    if (a && (a.firebaseAuthUid === auth.uid || a.uid === auth.uid)) return "operator";
    throw deny();
  }

  const isOwnerOfTarget = async (): Promise<boolean> => {
    if (auth.uid === userId) return true;
    if (claim.role === "landlord" && claim.agentId === userId) return true;
    const u = (await db.doc(`users/${userId}`).get()).data();
    return !!u && u.firebaseAuthUid === auth.uid && !u.memberOf;
  };

  if (t.officeId) {   // an office's own Paystack account: its admin (when the owner allowed `own`), or the owner
    const officeId = String(t.officeId);
    const office = (await db.doc(`users/${userId}/offices/${officeId}`).get()).data();
    if (!office || office.status === "closed") throw new HttpsError("not-found", "office-required");
    if (office.paystackMode !== "own") throw new HttpsError("failed-precondition", "paystack-mode-not-own");
    if (await isOwnerOfTarget()) return "office";
    const actor = await resolveActor(db, auth).catch(() => null);
    if (actor && actor.rootId === userId && actor.role === "office_admin" && actor.officeId === officeId) return "office";
    throw deny();
  }

  if (await isOwnerOfTarget()) return "owner";
  throw deny();
}
