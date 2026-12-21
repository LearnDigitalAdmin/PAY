/** Fee flags (PAY side). Same shape as Register's functions/src/fees/feeFlags.ts: one Desk request per school involved, none moves money. */
import { createHash } from "crypto";
import { FEE_COL, feeDb } from "./db";

export type FeeFlagKind = "pay_code_not_unique" | "student_not_unique" | "confirmation_failed" | "school_code_claimed";
const TEXT: Record<FeeFlagKind, { subject: string; what: string }> = {
  pay_code_not_unique: { subject: "School code matches more than one school", what: "A payer entered a school code that could point to more than one school." },
  student_not_unique: { subject: "Admission number matches more than one student", what: "A payer entered an admission number that matches more than one student." },
  confirmation_failed: { subject: "Payer could not confirm the student", what: "A payer could not confirm the student's name after two attempts." },
  school_code_claimed: { subject: "School code already claimed by another account", what: "A sign-up tried to use a school code that already belongs to another school." },
};
const TOP_DESK = "COG-0000";
const clip = (s: string, n: number): string => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const isDeskCode = (c: string): boolean => /^COG-\d{4,}$/.test(c);

export interface FlagSchool { schoolId: string; name: string; supportAgents?: Record<string, unknown> | null }
export interface FlagInput { kind: FeeFlagKind; payCodeEntered?: string; admissionNoEntered?: string; payerPhone?: string; schools: FlagSchool[]; now?: number }

export function flagId(i: Pick<FlagInput, "kind" | "payCodeEntered" | "admissionNoEntered" | "payerPhone">, now: number): string {
  const day = new Date(now).toISOString().slice(0, 10);
  return createHash("sha1").update([i.kind, i.payCodeEntered ?? "", i.admissionNoEntered ?? "", (i.payerPhone ?? "").replace(/\D/g, ""), day].join("|")).digest("hex").slice(0, 20);
}

export async function raiseFeeFlag(input: FlagInput): Promise<string> {
  const db = feeDb(); const now = input.now ?? Date.now(); const id = flagId(input, now); const t = TEXT[input.kind];
  const create = async (path: string, data: Record<string, unknown>) => { try { await db.doc(path).create(data); } catch (e) { if ((e as { code?: unknown }).code !== 6 && !/ALREADY_EXISTS/.test(String((e as Error).message))) throw e; } };
  await create(`${FEE_COL.flags}/${id}`, { kind: input.kind, status: "open", payCodeEntered: input.payCodeEntered ?? null, admissionNoEntered: input.admissionNoEntered ?? null, payerPhone: input.payerPhone ?? null, schoolIds: input.schools.map((s) => s.schoolId), createdAt: now });
  for (const s of input.schools) {
    const agents = Object.keys(s.supportAgents ?? {}).filter((c) => isDeskCode(c) && c !== TOP_DESK && !!(s.supportAgents as Record<string, unknown>)[c]).sort();
    const last4 = (input.payerPhone ?? "").replace(/\D/g, "").slice(-4) || "unknown";
    await create(`${FEE_COL.deskRequests}/${s.schoolId}_flag_${id}`, {
      kind: "support", status: "new", entityCode: s.schoolId, entityName: s.name, requesterName: "Shule Yangu (automatic)", requesterPhone: "", category: "payments",
      subject: clip(`[FEE FLAG] ${t.subject}`, 120),
      message: clip(`${t.what}\nCode entered: ${input.payCodeEntered || "n/a"}. Admission number entered: ${input.admissionNoEntered || "n/a"}. Payer: phone ending ${last4}.\nNo payment was started and no money has moved. Please verify with the school and the payer which student this is for, then reply here. Flag reference: ${id}.`, 1900),
      targetDeskCodes: agents.length ? agents : [TOP_DESK], createdAt: now,
    });
  }
  return id;
}
