// Contract section 10 — where does a property's rent settle? office `own` + paymentInfo -> the office; otherwise the root.
import type * as admin from "firebase-admin";
import { HO_OFFICE_ID } from "./types";

export interface SettlementAccount { accountId: string; source: "office" | "ho" | "landlord"; officeId: string }

/**
 * `rootDoc` is optional so callers that already hold users/{rootId} (rentCharge) do not read it twice.
 * Throws Error("no-settlement-account") when neither the office nor the root has a Paystack subaccount; callers map that to
 * their existing "Agent has not set up payment account" error.
 */
export async function resolveSettlementAccount(db: admin.firestore.Firestore, rootId: string, propertyId: number | string | null | undefined, rootDoc?: Record<string, any>): Promise<SettlementAccount> {
  const root = rootDoc ?? ((await db.doc(`users/${rootId}`).get()).data() ?? {});
  let officeId = HO_OFFICE_ID;
  if (propertyId !== null && propertyId !== undefined && propertyId !== "") {
    const p = await db.doc(`users/${rootId}/properties/${propertyId}`).get();
    const o = p.data()?.officeId;
    if (typeof o === "string" && o) officeId = o;
  }
  if (officeId !== HO_OFFICE_ID) {
    const office = (await db.doc(`users/${rootId}/offices/${officeId}`).get()).data();
    const acct = office?.paymentInfo?.accountId;
    if (office && office.status !== "closed" && office.paystackMode === "own" && typeof acct === "string" && acct) return { accountId: acct, source: "office", officeId };
  }
  const accountId = root.paymentInfo?.accountId;
  if (typeof accountId !== "string" || !accountId) throw new Error("no-settlement-account");
  const isAgency = root.accountType === "agency";
  return { accountId, source: isAgency ? "ho" : "landlord", officeId };
}
