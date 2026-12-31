/**
 * The serving desk agent's cut of a school fee. It comes ONLY out of the company's service fee: the school receives exactly
 * what it did before and the parent pays exactly what they did before. Paystack flat split, the school bearing Paystack's fee
 * (as a plain school-fee charge already does); the main account keeps the service fee minus the desk's share.
 */
import * as crypto from "crypto";
import axios from "axios";
import { getDeskConfig, Rank } from "../desk/config";
import { DESK, deskDb } from "../desk/db";
import { PAYSTACK_API_BASE, PAYSTACK_SECRET_KEY } from "../desk/paystack";

export interface ServingDesk { agentId: string; agentCode: string; rank: Rank }
export interface DeskShare { splitCode: string; shareMinor: number; pct: number }

export const deskShareMinor = (serviceFeeMinor: number, pct: number): number =>
  Math.max(0, Math.min(serviceFeeMinor - 1, Math.floor((serviceFeeMinor * pct) / 100)));

/** null = charge without a desk share (no payout account yet, share too small, or Paystack unavailable). Never throws. */
export async function planDeskShare(desk: ServingDesk, p: { schoolSubaccount: string; chargeMinor: number; serviceFeeMinor: number }): Promise<DeskShare | null> {
  try {
    const pct = (await getDeskConfig()).subShareByRank[desk.rank] ?? 0;
    const share = deskShareMinor(p.serviceFeeMinor, pct);
    if (share < 1) return null;
    const sub = ((await deskDb().collection("agents").doc(desk.agentId).get()).data() as { paymentInfo?: { accountId?: unknown } } | undefined)?.paymentInfo?.accountId;
    if (typeof sub !== "string" || !sub.startsWith("ACCT_") || sub === p.schoolSubaccount) return null;
    const subaccounts = [{ subaccount: p.schoolSubaccount, share: p.chargeMinor - p.serviceFeeMinor }, { subaccount: sub, share }];
    const key = crypto.createHash("sha256").update(`sfflat|${subaccounts.map((s) => `${s.subaccount}:${s.share}`).join("|")}`).digest("hex").slice(0, 32);
    const ref = deskDb().collection(DESK.splitCodes).doc(key);
    const hit = ((await ref.get()).data() as { splitCode?: string } | undefined)?.splitCode;
    if (hit) return { splitCode: hit, shareMinor: share, pct };
    const res = await axios.post(`${PAYSTACK_API_BASE}/split`, {
      name: `Shule desk ${key.slice(0, 8)}`, type: "flat", currency: "KES", subaccounts,
      bearer_type: "subaccount", bearer_subaccount: p.schoolSubaccount,
    }, { timeout: 15_000, headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY.value()}`, "Content-Type": "application/json" } });
    const splitCode = res.data?.status ? res.data?.data?.split_code : undefined;
    if (typeof splitCode !== "string" || !splitCode) return null;
    await ref.set({ splitCode, subs: subaccounts, type: "flat", label: "schoolfee", createdAt: Date.now() });
    return { splitCode, shareMinor: share, pct };
  } catch (e) {
    console.error("school fee desk share skipped:", (e as Error)?.message);
    return null;
  }
}
