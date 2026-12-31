/**
 * Desk dashboard counter: an APPROVED (active) desk agent serves a walk-in parent. Connect to a school that is collecting fees
 * (its school code) → open a student (admission number + first name) → balances, fee structure, receipts → M-PESA prompt to a
 * number on the school's record or one the parent gives. The agent never records money; only the Paystack webhook credits it.
 * The caller is the signed-in Firebase user; approval is re-read on every call.
 */
import { deskDb, DESK } from "../desk/db";
import type { Rank } from "../desk/config";
import { checkSafaricomPhone } from "../phone/safaricom";
import { makeChallenge, readChallenge, SCHOOLFEE_API_KEY } from "./auth";
import { FEE_COL, feeDb } from "./db";
import { createDocLink, docUrl } from "./docs";
import type { ServingDesk } from "./deskShare";
import { totalOwedMinor } from "./ledger";
import { checkPayCode } from "./payCode";
import { StructureData, structuresForClass } from "./structures";
import {
  Charge, Fail, StudentDoc, chargesToItems, collectionState, firstNameKey, loadSchool, normaliseAdmissionNo, paymentStatus,
  previewForStudent, rateOk, startForStudent,
} from "./service";

const fail = (code: string, message: string): Fail => ({ ok: false, code, message });
const RANKS = ["clerk", "senior", "lead", "admin"];
const DAY = 86_400_000;
const TICKET_MS = 30 * 60_000;
type Rec = Record<string, unknown>;
type Opened = { ok: true; studentId: string; schoolId: string; st: StudentDoc & { parentPhone?: string; parentWhatsApp?: string }; schoolName: string };

async function approvedAgent(uid: string): Promise<ServingDesk | null> {
  const a = (await deskDb().collection(DESK.agents).doc(uid).get()).data() as Rec | undefined;
  if (!a || a.status !== "active" || !RANKS.includes(String(a.rank)) || !a.agentCode) return null;
  return { agentId: uid, agentCode: String(a.agentCode), rank: a.rank as Rank };
}

/** The school behind a school code, only while it is set up and switched on for fee payments. */
async function collectingSchool(payCode: unknown, now: number): Promise<Fail | { ok: true; schoolId: string; payCode: string; schoolName: string }> {
  const code = checkPayCode(payCode);
  const unknown = fail("NO_SCHOOL", "That school code is not recognised. It is printed on the school's fee notice.");
  if (!code.ok) return unknown;
  const schoolId = ((await feeDb().doc(`${FEE_COL.schoolCodes}/${code.code}`).get()).data() as { schoolId?: string } | undefined)?.schoolId;
  if (!schoolId) return unknown;
  const { school, settings, settlement } = await loadSchool(schoolId);
  if (!school || settings?.payCode !== code.code) return unknown;
  if (!collectionState(settings, settlement, now).active) return fail("NOT_ACCEPTING", `${school.name ?? "This school"} has not switched on fee payments yet. Ask the school to finish its payment setup.`);
  return { ok: true, schoolId, payCode: code.code, schoolName: school.name ?? "School" };
}

/** Numbers the school holds for this parent. The browser only ever sees them masked and pays by reference. */
function recordPhones(st: Opened["st"]): { ref: "parent" | "whatsapp"; e164: string }[] {
  const out: { ref: "parent" | "whatsapp"; e164: string }[] = [];
  for (const [ref, raw] of [["parent", st.parentPhone], ["whatsapp", st.parentWhatsApp]] as const) {
    const p = checkSafaricomPhone(raw);
    if (p.ok && !out.some((x) => x.e164 === p.e164)) out.push({ ref, e164: p.e164 });
  }
  return out;
}
const maskPhone = (e164: string): string => `0${e164.replace(/\D/g, "").slice(3, 6)}***${e164.slice(-3)}`;

async function openTicket(agent: ServingDesk, ticket: unknown, now: number): Promise<Fail | Opened> {
  const t = readChallenge(SCHOOLFEE_API_KEY.value(), ticket, now);
  if (!t || t.ph !== `desk:${agent.agentId}`) return fail("TICKET", "This student was closed for safety. Please find them again.");
  const st = (await feeDb().doc(`${FEE_COL.students}/${t.st}`).get()).data() as Opened["st"] | undefined;
  if (!st || st.schoolId !== t.sc || st.archived) return fail("STUDENT_NOT_FOUND", "We could not find that student.");
  const { school } = await loadSchool(t.sc);
  return { ok: true, studentId: t.st, schoolId: t.sc, st, schoolName: school?.name ?? "School" };
}

/** Everything the counter shows: balances (with arrears and credit), the class fee structure, recent receipts, phones. */
async function statement(s: Opened, now: number) {
  const db = feeDb();
  const [accSnap, structures, rcpts] = await Promise.all([
    db.doc(`${FEE_COL.accounts}/${s.schoolId}_${s.studentId}`).get(),
    structuresForClass(s.schoolId, s.st.classCode ?? ""),
    db.collection(FEE_COL.receipts).where("studentId", "==", s.studentId).limit(100).get(),
  ]);
  const a = accSnap.data() as { charges?: Record<string, Charge>; creditMinor?: number } | undefined;
  const charges = Object.values(a?.charges ?? {}).filter((c) => c.balanceMinor > 0).sort((x, y) => x.dueAt - y.dueAt)
    .map((c) => ({ name: c.name, termKey: c.termKey, balanceMinor: c.balanceMinor, dueAt: c.dueAt, overdue: c.dueAt < now }));

  let structure = null;
  const d = structures[0];
  if (d) {
    const sd = d.data() as StructureData;
    let code = sd.linkCode;
    if (!code || sd.linkVer !== sd.updatedAt) {
      code = await createDocLink({ kind: "structure", schoolId: s.schoolId, termKey: sd.termKey, classCode: sd.classCode, items: sd.items, dueAt: sd.dueAt }, now);
      await d.ref.update({ linkCode: code, linkVer: sd.updatedAt ?? null });
    }
    structure = { termKey: sd.termKey, items: sd.items.map((x) => ({ name: x.name, amountMinor: x.amountMinor })), dueAt: sd.dueAt, totalMinor: sd.items.reduce((n, x) => n + x.amountMinor, 0), link: docUrl(code) };
  }

  const recent = rcpts.docs.map((r) => ({ ref: r.ref, ...(r.data() as { schoolId?: string; receiptNo?: string; amountMinor?: number; paidAt?: number; linkCode?: string }) }))
    .filter((r) => r.schoolId === s.schoolId).sort((x, y) => Number(y.paidAt) - Number(x.paidAt)).slice(0, 5);
  const receipts = [];
  for (const r of recent) {
    let code = r.linkCode;
    if (!code) { code = await createDocLink({ kind: "receipt", schoolId: s.schoolId, receiptNo: String(r.receiptNo) }); await r.ref.update({ linkCode: code }); }
    receipts.push({ receiptNo: r.receiptNo, amountMinor: r.amountMinor, paidAt: r.paidAt, link: docUrl(code) });
  }

  return {
    schoolName: s.schoolName, studentName: s.st.name ?? "", admissionNo: s.st.admissionNo ?? "", classCode: s.st.classCode ?? "",
    owedMinor: totalOwedMinor(chargesToItems(a?.charges)), arrearsMinor: charges.filter((c) => c.overdue).reduce((n, c) => n + c.balanceMinor, 0),
    creditMinor: a?.creditMinor ?? 0, charges, structure, receipts, phones: recordPhones(s.st).map((p) => ({ ref: p.ref, masked: maskPhone(p.e164) })),
  };
}

async function findStudent(agent: ServingDesk, i: Rec, now: number) {
  const school = await collectingSchool(i.payCode, now); if (!school.ok) return school;
  if (!(await rateOk(`dfind|${agent.agentId}`, 150, DAY))) return fail("RATE", "You have reached today's lookup limit.");
  const noMatch = fail("NO_MATCH", "No student matches that admission number and first name.");
  const adm = typeof i.admissionNo === "string" ? normaliseAdmissionNo(i.admissionNo) : "";
  const typed = firstNameKey(typeof i.firstName === "string" ? i.firstName : "");
  if (adm.length < 2 || adm.length > 24 || typed.length < 2) return noMatch;
  const found = (await feeDb().collection(FEE_COL.students).where("schoolId", "==", school.schoolId).where("admissionNo", "==", adm).limit(3).get())
    .docs.filter((d) => !(d.data() as StudentDoc).archived);
  if (found.length !== 1) return noMatch;
  if (!(await rateOk(`dtry|${agent.agentId}|${found[0].id}`, 10, DAY))) return fail("RATE", "Too many tries for this student today.");
  const st = found[0].data() as Opened["st"];
  if (firstNameKey(st.name ?? "") !== typed) return noMatch;
  const ticket = makeChallenge(SCHOOLFEE_API_KEY.value(), { v: 1, sc: school.schoolId, st: found[0].id, ph: `desk:${agent.agentId}`, exp: now + TICKET_MS });
  console.log(`desk ${agent.agentCode} opened student ${school.schoolId}_${found[0].id}`);
  return { ok: true, ticket, ...(await statement({ ok: true, studentId: found[0].id, schoolId: school.schoolId, st, schoolName: school.schoolName }, now)) };
}

async function status(agent: ServingDesk, reference: unknown) {
  if (typeof reference !== "string" || !/^SFP_[A-Za-z0-9_-]{4,80}$/.test(reference)) return fail("NOT_FOUND", "Payment not found.");
  const p = (await feeDb().doc(`${FEE_COL.payments}/${reference}`).get()).data() as { deskAgentId?: string; schoolId?: string; receiptNo?: string; deskShareMinor?: number } | undefined;
  if (!p || p.deskAgentId !== agent.agentId) return fail("NOT_FOUND", "Payment not found.");
  const r = await paymentStatus(reference);
  if (!r.ok || r.status !== "success" || !p.receiptNo) return r;
  const ref = feeDb().doc(`${FEE_COL.receipts}/${p.receiptNo}`);
  let code = (await ref.get()).data()?.linkCode as string | undefined;
  if (!code) { code = await createDocLink({ kind: "receipt", schoolId: String(p.schoolId), receiptNo: p.receiptNo }); await ref.update({ linkCode: code }); }
  return { ...r, link: docUrl(code), earnedMinor: p.deskShareMinor ?? 0 };
}

export async function deskFeeAction(uid: string, i: Rec, now = Date.now()): Promise<unknown> {
  const agent = await approvedAgent(uid);
  if (!agent) return fail("FORBIDDEN", "Only an approved, active desk can serve school fees.");
  switch (i.action) {
    case "school": {
      if (!(await rateOk(`dschool|${uid}`, 200, DAY))) return fail("RATE", "You have reached today's lookup limit.");
      return collectingSchool(i.payCode, now);
    }
    case "student": return findStudent(agent, i, now);
    case "statement": {
      const s = await openTicket(agent, i.ticket, now); if (!s.ok) return s;
      return { ok: true, ticket: i.ticket, ...(await statement(s, now)) };
    }
    case "quote": {
      const s = await openTicket(agent, i.ticket, now); if (!s.ok) return s;
      return previewForStudent({ schoolId: s.schoolId, studentId: s.studentId, amountMinor: i.amountMinor, allowOver: true }, now);
    }
    case "pay": {
      const s = await openTicket(agent, i.ticket, now); if (!s.ok) return s;
      const onRecord = recordPhones(s.st).find((p) => p.ref === i.phoneRef)?.e164;
      const phone = checkSafaricomPhone(onRecord ?? i.payPhone);
      if (!phone.ok) return fail("BAD_PHONE", phone.message);
      return startForStudent({ schoolId: s.schoolId, studentId: s.studentId, phone: phone.e164, amountMinor: i.amountMinor, by: "desk", allowOver: i.allowOver === true, desk: agent }, now);
    }
    case "status": return status(agent, i.reference);
    default: return fail("ACTION", "Unknown action.");
  }
}
