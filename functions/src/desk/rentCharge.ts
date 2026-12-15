// The ONE function that starts a rent STK push. processPayment (landlord / tenant initiated) calls it, and so will the
// desk-initiated batch runner. Extracted from processPayment — the Paystack call, the records and the payload are the
// same; what changed is the money: see ./rentFees — the tenant is charged rent + a capped surcharge, the landlord's
// subaccount receives EXACTLY rent - (its part of Paystack's fee + the plan's convenience fee, 0.15%-0.75%), via a flat split.
// That deduction is the COLLECTION COST. An agency bears it out of its commission, not out of the landlord's rent (see ./rentFees):
// it is stored in full on the payment record and the transaction document so PMS can account for it per payment.
import * as admin from "firebase-admin";
import axios from "axios";
import { HttpsError } from "firebase-functions/v2/https";
import { deskDb } from "./db";
import { getDeskConfig } from "./config";
import { resolveDeskOwner } from "./owner";
import { rentFees, RENT_FEE_RULES, RENT_FEE_SCHEDULE_VERSION } from "./rentFees";
import { checkSafaricomPhone } from "../phone/safaricom";
import { floorPct2, toBps } from "./money";
import { getOrCreateFlatSplit, type FlatSub } from "./split";
import { writeDeskAudit } from "./events";
import { PAYSTACK_API_BASE, PAYSTACK_SECRET_KEY } from "./paystack";
import type { DeskCommission } from "./types";
import { landlordDealFeeShare, planLandlordSplit } from "../landlordMgmt";
import { resolveSettlementAccount, type SettlementAccount } from "../pmsMultiUser/settlement";

export interface RentChargeInput {
  email: string;
  /** KES the tenant pays now (what the STK prompt asks for). */
  amount: number;
  currency: string;
  phone: string;
  provider: string;
  metadata: { userId: string; userName: string; invoiceId: string; billingMonth: string; arrears: unknown; agentId: string };
  /** Set only for a desk-initiated charge. The 3-way split applies only if this desk is the landlord's owner. */
  desk?: { agentId: string; batchId: string };
}

export interface RentChargeResult { reference: string; status: string; displayText: string; accountReference?: string }

/** +254XXXXXXXXX for Paystack's Kenya M-Pesa charge. Accepts 0701234567, 701234567, 254701234567, +254..., or a number. Throws on anything else. */
export function formatKenyaPhone(phone: unknown): string {
  const c = checkSafaricomPhone(phone);
  if (!c.ok) throw new HttpsError("invalid-argument", c.message);
  return c.e164;
}

export async function initiateRentCharge(input: RentChargeInput): Promise<RentChargeResult> {
  const db = deskDb();
  const { email, amount, currency, phone, provider, metadata } = input;
  const { userId, userName, invoiceId, billingMonth, arrears, agentId } = metadata;

  const rentMinor = Math.round(Number(amount) * 100);
  if (!Number.isSafeInteger(rentMinor) || rentMinor <= 0) throw new HttpsError("invalid-argument", "Amount must be greater than zero");

  // The landlord (PAY/PMS call the landlord `agent`: users/{uid}); paymentInfo.accountId = the landlord's rent subaccount.
  const landlordDoc = await db.collection("users").doc(agentId).get();
  if (!landlordDoc.exists) throw new HttpsError("not-found", "Agent not found in database");
  const landlord = landlordDoc.data() as { paymentInfo?: { accountId?: string }; tier?: string; landlordCode?: string; customPlatformPct?: number };
  // Multi-user: the property's office may settle to its OWN Paystack account (office `own`), otherwise to the account root.
  const inv = (await db.doc(`users/${agentId}/invoices/${invoiceId}`).get()).data();
  const invoiceProperty = inv?.propertyId ?? null;
  // Rent is settled first, then bills: only the rent part of this payment can earn commission or carry deductions.
  const rentDueMinor = Math.round((Number(inv?.rentAmount) || 0) * 100), paidMinor = Math.round((Number(inv?.amountPaid) || 0) * 100);
  const baseMinor = rentDueMinor > 0 ? Math.max(0, Math.min(rentMinor, rentDueMinor - paidMinor)) : rentMinor;
  let settlement: SettlementAccount;
  try { settlement = await resolveSettlementAccount(db, agentId, invoiceProperty, landlord as Record<string, any>); }
  catch { throw new HttpsError("failed-precondition", "Agent has not set up payment account. Please configure payment details first."); }
  const landlordSub = settlement.accountId;
  const settlementOfficeId = settlement.officeId;

  // Desk part: only a desk that OWNS this landlord earns on rent. Any failure degrades to the normal two-way split.
  let ownerDesk: { agentId: string; agentCode: string; subaccountCode: string } | null = null;
  const entityKey = landlord.landlordCode ? `pms:${landlord.landlordCode}` : "";
  if (input.desk && entityKey) {
    try {
      const owner = await resolveDeskOwner(entityKey);
      if (owner && owner.agentId === input.desk.agentId) ownerDesk = owner;
    } catch (err) {
      console.error("Desk rent resolution failed — charging with the normal two-way split:", (err as Error)?.message);
      await writeDeskAudit({ action: "desk_rent_resolution_failed", agentId: input.desk.agentId, entityKey, meta: { batchId: input.desk.batchId, error: String((err as Error)?.message ?? err).slice(0, 300) } });
    }
  }

  const cfg = await getDeskConfig();
  // Property under a landlord management agreement: tenant pays only the invoice amount, the agency covers all Paystack costs.
  const dealShare = await landlordDealFeeShare(db, agentId, invoiceProperty);   // null = not under a landlord agreement
  const fees = rentFees(rentMinor, landlord.tier, landlord.customPlatformPct, dealShare ?? undefined);   // the platform cut follows the landlord's plan
  // An owning desk earns rentDeskSharePct of the (plan-based) convenience fee (a flat amount, paid out by the split).
  const agentMinor = ownerDesk ? Math.floor((fees.convenienceMinor * toBps(cfg.rentDeskSharePct)) / 10000) : 0;
  // Landlord management (agency): commission + pre-agreed deductions are cut first; in direct-pay mode the landlord's net share is split straight to the landlord's own subaccount.
  const lm = await planLandlordSplit(db, agentId, invoiceProperty, rentMinor, fees.netPayoutMinor, { baseMinor, rentSettlement: String(inv?.rentSettlement ?? "") });
  const subs: FlatSub[] = lm?.direct && lm.landlordSub && lm.landlordMinor > 0
    ? [{ subaccount: lm.landlordSub, amountMinor: lm.landlordMinor }, { subaccount: landlordSub, amountMinor: lm.agencyMinor }]
    : [{ subaccount: landlordSub, amountMinor: fees.netPayoutMinor }];
  if (ownerDesk && agentMinor > 0) subs.push({ subaccount: ownerDesk.subaccountCode, amountMinor: agentMinor });
  const splitCode = await getOrCreateFlatSplit(subs, "rent", fees.chargeMinor);

  const formattedPhone = formatKenyaPhone(phone);
  const reference = `INV_${userId}_${Date.now()}`;
  // The desk ledger works in % of what settles (gross - real fee); express the flat agent amount that way, rounded DOWN.
  const expectedSettled = fees.chargeMinor - Math.min(Math.round(fees.chargeMinor * RENT_FEE_RULES.paystackPct / 100), RENT_FEE_RULES.paystackCapMinor);
  const agentSharePct = agentMinor > 0 ? floorPct2((agentMinor * 100) / expectedSettled) : 0;
  const deskCommission: DeskCommission | null = ownerDesk && agentSharePct > 0
    ? { agentCode: ownerDesk.agentCode, agentId: ownerDesk.agentId, sharePct: agentSharePct, rule: "rent", entityKey }
    : null;

  const chargePayload = {
    email,
    amount: fees.chargeMinor,   // the tenant pays rent + surcharge; the invoice is still credited the rent
    currency,
    mobile_money: { phone: formattedPhone, provider },
    reference,
    split_code: splitCode,
    metadata: {
      userId, userName, invoiceId, billingMonth, arrears, agentId, originalAmount: amount, officeId: settlementOfficeId,
      rentMinor: fees.rentMinor, tenantFeeMinor: fees.tenantFeeMinor, chargeMinor: fees.chargeMinor, netPayoutMinor: fees.netPayoutMinor,
      ...(input.desk ? { deskBatchId: input.desk.batchId, deskAgentId: input.desk.agentId } : {}),
    },
  };

  const paystackResponse = await axios.post(`${PAYSTACK_API_BASE}/charge`, chargePayload, {
    headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY.value()}`, "Content-Type": "application/json" },
  });
  if (!paystackResponse.data.status) {
    throw new HttpsError("internal", `Paystack API error: ${paystackResponse.data.message}`);
  }
  const tx = paystackResponse.data.data;
  const status = tx.status || "pending";   // can be "pay_offline", "pending", etc.

  const paymentRecord = {
    userName, agentId, amount, arrears, invoiceId, billingMonth, currency, phone: formattedPhone, provider,
    reference: tx.reference, status, displayText: tx.display_text, accountReference: tx.account_reference,
    initiatedAt: new Date().toISOString(), subaccountCode: landlordSub, commissionRate: fees.conveniencePct, splitCode,
    // collected = `amount` (the rent); the landlord is deducted, the tenant paid the surcharge on top
    tenantFee: fees.tenantFeeMinor / 100, chargedAmount: fees.chargeMinor / 100, landlordPaystackFee: fees.landlordPaystackMinor / 100,
    convenienceFee: fees.convenienceMinor / 100, totalDeductions: fees.deductionsMinor / 100, netPayout: fees.netPayoutMinor / 100,
    collectionCost: fees.collectionCostMinor / 100, feeVersion: RENT_FEE_SCHEDULE_VERSION,
  };
  await db.collection("payments").doc(userId).collection("billingMonths").doc(billingMonth).set(
    { payments: admin.firestore.FieldValue.arrayUnion(paymentRecord), lastUpdated: admin.firestore.FieldValue.serverTimestamp() },
    { merge: true },
  );

  const txnDoc: Record<string, unknown> = {
    userName, email, phone: formattedPhone, provider, currency, userId, agentId, invoiceId, billingMonth, amount, arrears, officeId: settlementOfficeId,
    status, reference: tx.reference, displayText: tx.display_text, accountReference: tx.account_reference, splitCode,
    // the money, so the books can be audited from the document alone
    tier: String(landlord.tier ?? "").toLowerCase() || null,
    rentMinor: fees.rentMinor, tenantFeeMinor: fees.tenantFeeMinor, chargeMinor: fees.chargeMinor,
    paystackEstimateMinor: fees.paystackEstimateMinor, landlordPaystackMinor: fees.landlordPaystackMinor,
    conveniencePct: fees.conveniencePct, convenienceMinor: fees.convenienceMinor, deductionsMinor: fees.deductionsMinor, netPayoutMinor: fees.netPayoutMinor, agentMinor,
    // v2 accounting contract: what collecting this payment cost the account holder (PMS cuts it from an agency's commission)
    collectionCostMinor: fees.collectionCostMinor, feeVersion: RENT_FEE_SCHEDULE_VERSION,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  };
  if (deskCommission) txnDoc.deskCommission = deskCommission;
  if (dealShare !== null) txnDoc.tenantSharePct = dealShare;   // landlord agreement: share of the 1.5% the tenant pays (0 = agency bears it all)
  if (lm) txnDoc.landlordPlan = { ...lm, propertyId: String(invoiceProperty) };
  if (input.desk) { txnDoc.deskBatchId = input.desk.batchId; txnDoc.deskAgentId = input.desk.agentId; }
  await db.collection("transactions").doc(tx.reference).set(txnDoc);

  return { reference: tx.reference, status: tx.status, displayText: tx.display_text || "Check your phone for the M-Pesa prompt", accountReference: tx.account_reference };
}

