// Who may sign or stamp for an agency. Roles: sign = owner, manager, office_admin, agent; stamp = owner, manager, office_admin.
import type * as admin from "firebase-admin";
import { HttpsError } from "firebase-functions/v2/https";
import { normalizeKePhone } from "../mychama/config";
import { forbidden, type Actor } from "../pmsMultiUser/authz";
import type { Signer } from "./store";

export async function staffSigner(db: admin.firestore.Firestore, a: Actor, token: Record<string, unknown>): Promise<Signer> {
  if (!["owner", "manager", "office_admin", "agent"].includes(a.role)) throw forbidden();
  // A member signs with their own number only; the owner may fall back to the account's number.
  const raw = a.member ? a.member.phone : String(token.otp_phone || token.phone_number || a.root.phone || "");
  const phone = normalizeKePhone(raw);
  if (!phone) throw new HttpsError("failed-precondition", "Add your phone number to your profile first.");
  return { uid: a.uid, name: String(a.member?.name || a.root.name || a.root.businessName || ""), phone, canStamp: a.role !== "agent" };
}
