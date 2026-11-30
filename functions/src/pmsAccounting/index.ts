// pmsAccountingBilling — the signed-in PMS account's plan and SMS payments, for the agent's expense accounts.
//   request : {}                      (the caller is identified by their sign-in, never by a client-supplied id)
//   response: { rows: BillingRow[] }  newest first
// Read-only; it never changes anything, so it is safe to retry and safe to deploy on its own.
import { onCall, HttpsError, type CallableRequest } from "firebase-functions/v2/https";
import { REGION, plotDb } from "../mychama/config";
import { resolveActor } from "../pmsMultiUser/authz";
import { mergeBilling, smsRow, subscriptionRow, type BillingRow } from "./billing";

export const pmsAccountingBilling = onCall({ region: REGION, memory: "256MiB", timeoutSeconds: 30, maxInstances: 10, cors: true },
  async (req: CallableRequest<unknown>): Promise<{ rows: BillingRow[] }> => {
    if (!req.auth) throw new HttpsError("unauthenticated", "Please sign in.");
    const db = plotDb();
    // Any member resolves to the ACCOUNT ROOT (claim.agentId / live member doc); plan and SMS billing is the owner's and the accountant's to see.
    const actor = await resolveActor(db, req.auth);
    if (actor.role !== "owner" && actor.role !== "accountant") throw new HttpsError("permission-denied", "forbidden-role");
    const userId = actor.rootId;
    const [subs, sms] = await Promise.all([
      db.collection("subscriptions").where("userId", "==", userId).where("status", "==", "success").limit(300).get(),
      db.collection("sms-topup-transactions").where("userId", "==", userId).where("status", "==", "success").limit(300).get(),
    ]);
    return { rows: mergeBilling([
      ...subs.docs.map((d) => subscriptionRow(d.id, d.data())),
      ...sms.docs.map((d) => smsRow(d.id, d.data())),
    ]) };
  });
