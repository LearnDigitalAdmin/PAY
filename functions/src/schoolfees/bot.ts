/**
 * The Shule Yangu WhatsApp bot's backend. DESK is only the screen: every identity, role and money decision is made here.
 *
 *  Login   botLogin (SMS code, or email for staff) -> botVerify -> a signed session token bound to that phone number.
 *  Parent  pChildren, pBalance, pReceipts, pStructure, pAttendance, pPay, pStatus   (the phone is on the student's record)
 *  Teacher tClassFees, tAttendance                                                    (own classes; whole-school teachers: all)
 *  Admin   aSummary, aDefaulters, aReceipts, aPay, aStructureSms                      (the school's admin)
 * Roles are looked up fresh on every call, so removing a teacher or changing a parent's number takes effect at once.
 */
import * as crypto from "crypto";
import { sendHpSms } from "../hpSms";
import { sendEmail, emailHtml } from "../email/brevo";
import { deskDb } from "../desk/db";
import { checkSafaricomPhone } from "../phone/safaricom";
import { FEE_COL, feeDb } from "./db";
import { Charge, Fail, chargesToItems, loadSchool, normaliseAdmissionNo, paymentStatus, previewForStudent, rateOk, startForStudent } from "./service";
import { SCHOOLFEE_API_KEY, makeSession, readSession } from "./auth";
import { normalisePhone, sendStructureSms } from "./notify";
import { createDocLink, docUrl } from "./docs";
import { totalOwedMinor } from "./ledger";
import { StructureData, structuresForClass } from "./structures";

const fail = (code: string, message: string): Fail => ({ ok: false, code, message });
const sha = (s: string): string => crypto.createHash("sha256").update(s).digest("hex");
type Rec = Record<string, unknown>;
const nairobi = (ms: number): string => new Date(ms + 3 * 3_600_000).toISOString();
const today = (ms: number): string => nairobi(ms).slice(0, 10);

export const variants = (e164: string): string[] => { const n = e164.slice(4); return [`+254${n}`, `254${n}`, `0${n}`]; };

export interface Staff { uid: string; role: "schoolAdmin" | "teacherAdmin"; schoolId: string; schoolName: string; email: string | null; assignedClasses: string[]; displayName: string; bursar?: boolean }
export interface Kid { studentId: string; name: string; classCode: string; schoolId: string; schoolName: string; admissionNo: string }

/**
 * A user record as fee staff, or null. A bursar counts only while the school admin's approval stands (`schoolStaff`, written
 * by Register's server). Every admin action here is a fee action, so an approved bursar acts as `schoolAdmin`, flagged.
 */
export async function toStaff(uid: string, u: Rec, email: string | null): Promise<Staff | null> {
  const schoolId = String(u.schoolId ?? "");
  if (!schoolId || (u.role !== "schoolAdmin" && u.role !== "teacherAdmin" && u.role !== "bursar")) return null;
  const bursar = u.role === "bursar";
  if (bursar) {
    const list = (await feeDb().doc(`schoolStaff/${schoolId}`).get()).data()?.bursarUids as string[] | undefined;
    if (!list?.includes(uid)) return null;
  }
  return {
    uid, role: bursar ? "schoolAdmin" : (u.role as Staff["role"]), schoolId, schoolName: String(u.schoolName ?? ""), email,
    assignedClasses: Array.isArray(u.assignedClasses) ? (u.assignedClasses as string[]) : [], displayName: String(u.displayName ?? ""), ...(bursar ? { bursar } : {}),
  };
}

export async function findStaff(e164: string): Promise<Staff[]> {
  const snap = await feeDb().collection("users").where("phone", "in", variants(e164)).limit(10).get();
  const all = await Promise.all(snap.docs.map((d) => { const u = d.data() as Rec; return toStaff(d.id, u, typeof u.email === "string" ? u.email : null); }));
  return all.filter((s): s is Staff => !!s);
}
export async function findKids(e164: string): Promise<Kid[]> {
  const db = feeDb(); const v = variants(e164);
  const [a, b] = await Promise.all([db.collection(FEE_COL.students).where("parentPhone", "in", v).limit(20).get(), db.collection(FEE_COL.students).where("parentWhatsApp", "in", v).limit(20).get()]);
  const seen = new Map<string, Rec>();
  for (const d of [...a.docs, ...b.docs]) if (!(d.data() as Rec).archived) seen.set(d.id, { id: d.id, ...(d.data() as Rec) });
  const out: Kid[] = [];
  for (const [id, s] of seen) {
    const sch = (await db.doc(`${FEE_COL.schools}/${String(s.schoolId)}`).get()).data() as Rec | undefined;
    out.push({ studentId: id, name: String(s.name ?? ""), classCode: String(s.classCode ?? ""), schoolId: String(s.schoolId), schoolName: String(sch?.name ?? ""), admissionNo: String(s.admissionNo ?? "") });
  }
  return out;
}
const summary = (staff: Staff[], kids: Kid[]) => ({
  staff: staff.map((s) => ({ role: s.role, schoolId: s.schoolId, schoolName: s.schoolName, name: s.displayName, ...(s.bursar ? { bursar: true } : {}) })),
  children: kids.map((k) => ({ studentId: k.studentId, name: k.name, classCode: k.classCode, schoolName: k.schoolName })),
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────── login
export async function botLogin(i: Rec, now = Date.now()): Promise<Fail | { ok: true; channel: "sms" | "email"; sentTo: string }> {
  const ph = normalisePhone(i.phone); if (!ph) return fail("BAD_PHONE", "That is not a valid Kenyan phone number.");
  const [staff, kids] = await Promise.all([findStaff(ph), findKids(ph)]);
  if (!staff.length && !kids.length) return fail("NOT_REGISTERED", "This number is not on any school record. Please ask your school to add your number, then try again.");
  if (!(await rateOk(`otp|${ph}`, 3, 3_600_000)) || !(await rateOk(`otpd|${ph}`, 8, 86_400_000))) return fail("RATE", "Too many codes requested. Please wait an hour and try again.");
  const mail = i.channel === "email" ? staff.find((s) => s.email)?.email ?? null : null;
  if (i.channel === "email" && !mail) return fail("NO_EMAIL", "There is no email on file for this number. We will send the code by SMS instead.");
  const code = String(crypto.randomInt(100000, 1000000));
  await deskDb().collection("schoolOtps").doc(sha(ph).slice(0, 32)).set({ h: sha(`${code}|${ph}|${SCHOOLFEE_API_KEY.value()}`), exp: now + 5 * 60_000, tries: 0, ch: mail ? "email" : "sms", at: now });
  const text = `Your Shule Yangu code is ${code}. It works for 5 minutes. Never share it.`;
  if (mail) {
    const ok = await sendEmail(deskDb(), { to: mail, subject: "Your Shule Yangu login code", text, html: emailHtml("Your login code", [text]), kind: "notice", tag: "schoolfee-otp" });
    if (!ok) return fail("SEND_FAILED", "We could not send the email. Please try SMS.");
    return { ok: true, channel: "email", sentTo: mail.replace(/^(.).*(@.*)$/, "$1***$2") };
  }
  const r = await sendHpSms({ mobile: ph.slice(1), message: text, duplicateCheck: false, track: { product: "schoolfee", ref: "otp" } });
  if (!r.success) return fail("SEND_FAILED", "We could not send the SMS. Please try again in a minute.");
  return { ok: true, channel: "sms", sentTo: `${ph.slice(0, 7)}***${ph.slice(-2)}` };
}

export async function botVerify(i: Rec, now = Date.now()): Promise<Fail | ({ ok: true; token: string } & ReturnType<typeof summary>)> {
  const ph = normalisePhone(i.phone); if (!ph) return fail("BAD_PHONE", "That is not a valid Kenyan phone number.");
  const ref = deskDb().collection("schoolOtps").doc(sha(ph).slice(0, 32));
  const d = (await ref.get()).data() as { h?: string; exp?: number; tries?: number } | undefined;
  const code = typeof i.code === "string" ? i.code.replace(/\s/g, "") : "";
  if (!d || !d.exp || d.exp < now) return fail("CODE_EXPIRED", "That code has expired. Please ask for a new one.");
  if ((d.tries ?? 0) >= 3) { await ref.delete(); return fail("CODE_LOCKED", "Too many wrong codes. Please ask for a new one."); }
  const given = sha(`${code}|${ph}|${SCHOOLFEE_API_KEY.value()}`);
  if (!/^\d{6}$/.test(code) || given !== d.h) { await ref.update({ tries: (d.tries ?? 0) + 1 }); return fail("CODE_WRONG", "That code is not right. Please check and try again."); }
  await ref.delete();
  const [staff, kids] = await Promise.all([findStaff(ph), findKids(ph)]);
  return { ok: true, token: makeSession(SCHOOLFEE_API_KEY.value(), ph, now), ...summary(staff, kids) };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────── dispatcher
type Ctx = { ph: string; staffOk: boolean; staff: Staff[]; kids: Kid[] };
async function ctxFor(i: Rec, now: number): Promise<Fail | Ctx> {
  const ph = normalisePhone(i.phone); if (!ph) return fail("BAD_PHONE", "That is not a valid Kenyan phone number.");
  const s = readSession(SCHOOLFEE_API_KEY.value(), i.token, ph, now);
  if (!s) return fail("LOGIN", "Please log in again.");
  const [staff, kids] = await Promise.all([findStaff(ph), findKids(ph)]);
  return { ph, staffOk: s.se > now, staff: s.se > now ? staff : [], kids };
}
const staffFor = (c: Ctx, schoolId: unknown, admin: boolean): Staff | Fail => {
  const s = c.staff.find((x) => x.schoolId === schoolId && (!admin || x.role === "schoolAdmin"));
  if (s) return s;
  return c.staffOk ? fail("FORBIDDEN", "You are not allowed to do that.") : fail("LOGIN", "Please log in again.");
};
const kidFor = (c: Ctx, id: unknown): Kid | Fail => c.kids.find((k) => k.studentId === id) ?? fail("FORBIDDEN", "That child is not on your number.");
const isFail = (x: unknown): x is Fail => !!x && (x as Fail).ok === false;

export async function botAction(action: string, i: Rec, now = Date.now()): Promise<unknown> {
  if (action === "botLogin") return botLogin(i, now);
  if (action === "botVerify") return botVerify(i, now);
  const c = await ctxFor(i, now); if (isFail(c)) return c;
  const db = feeDb();
  switch (action) {
    case "botMe": return { ok: true, ...summary(c.staff, c.kids) };
    case "pChildren": {
      const accs = await Promise.all(c.kids.map((k) => db.doc(`${FEE_COL.accounts}/${k.schoolId}_${k.studentId}`).get()));
      return { ok: true, children: c.kids.map((k, n) => ({ studentId: k.studentId, name: k.name, classCode: k.classCode, schoolName: k.schoolName, owedMinor: Number((accs[n].data() as Rec | undefined)?.owedMinor ?? 0) })) };
    }
    case "pBalance": {
      const k = kidFor(c, i.studentId); if (isFail(k)) return k;
      const a = (await db.doc(`${FEE_COL.accounts}/${k.schoolId}_${k.studentId}`).get()).data() as { charges?: Record<string, Charge>; creditMinor?: number } | undefined;
      const charges = Object.values(a?.charges ?? {}).sort((x, y) => x.dueAt - y.dueAt).map((x) => ({ name: x.name, termKey: x.termKey, amountMinor: x.amountMinor, paidMinor: x.paidMinor, balanceMinor: x.balanceMinor, dueAt: x.dueAt }));
      return { ok: true, studentName: k.name, classCode: k.classCode, schoolName: k.schoolName, owedMinor: totalOwedMinor(chargesToItems(a?.charges)), creditMinor: a?.creditMinor ?? 0, charges };
    }
    case "pReceipts": {
      const k = kidFor(c, i.studentId); if (isFail(k)) return k;
      const snap = await db.collection(FEE_COL.receipts).where("studentId", "==", k.studentId).limit(30).get();
      const rows = snap.docs.map((d): Rec & { ref: FirebaseFirestore.DocumentReference } => ({ ...(d.data() as Rec), ref: d.ref })).filter((r) => r.schoolId === k.schoolId).sort((x, y) => Number(y.paidAt) - Number(x.paidAt)).slice(0, 5);
      const out = [];
      for (const r of rows) {
        let code = r.linkCode as string | undefined;
        if (!code) { code = await createDocLink({ kind: "receipt", schoolId: k.schoolId, receiptNo: String(r.receiptNo) }); await r.ref.update({ linkCode: code }); }
        out.push({ receiptNo: r.receiptNo, amountMinor: r.amountMinor, paidAt: r.paidAt, link: docUrl(code) });
      }
      return { ok: true, receipts: out };
    }
    case "pStructure": return structureFor(k0(c, i), now);
    case "pAttendance": {
      const k = kidFor(c, i.studentId); if (isFail(k)) return k;
      const from = today(now - 6 * 86_400_000);
      const snap = await db.collection("attendance").where("studentId", "==", k.studentId).limit(400).get();
      const days = snap.docs.map((d) => d.data() as Rec).filter((r) => r.schoolId === k.schoolId && String(r.date) >= from).map((r) => ({ date: String(r.date), status: String(r.status) })).sort((x, y) => x.date < y.date ? -1 : 1);
      return { ok: true, studentName: k.name, days };
    }
    case "pPay": {
      const k = kidFor(c, i.studentId); if (isFail(k)) return k;
      const p = checkSafaricomPhone(i.payPhone ?? c.ph); if (!p.ok) return fail("BAD_PHONE", p.message);
      return startForStudent({ schoolId: k.schoolId, studentId: k.studentId, phone: p.e164, amountMinor: i.amountMinor, by: "parent" }, now);
    }
    case "pStatus": return statusFor(c, i.reference);
    case "pQuote": {
      const k = kidFor(c, i.studentId); if (isFail(k)) return k;
      return previewForStudent({ schoolId: k.schoolId, studentId: k.studentId, amountMinor: i.amountMinor }, now);
    }
    // ── staff ──
    case "tClassFees": {
      const s = staffFor(c, i.schoolId, false); if (isFail(s)) return s;
      const cls = classAllowed(s, i.classCode); if (isFail(cls)) return cls;
      const snap = await db.collection(FEE_COL.accounts).where("schoolId", "==", s.schoolId).where("classCode", "==", cls).limit(500).get();
      const rows = snap.docs.map((d) => d.data() as Rec);
      const owing = rows.filter((r) => Number(r.owedMinor) > 0).sort((x, y) => Number(y.owedMinor) - Number(x.owedMinor));
      return { ok: true, classCode: cls, students: rows.length, paidUp: rows.length - owing.length, owing: owing.length, owedMinor: owing.reduce((n, r) => n + Number(r.owedMinor), 0), top: owing.slice(0, 10).map((r) => ({ name: String(r.studentName), owedMinor: Number(r.owedMinor) })) };
    }
    case "tAttendance": {
      const s = staffFor(c, i.schoolId, false); if (isFail(s)) return s;
      const cls = classAllowed(s, i.classCode); if (isFail(cls)) return cls;
      const r = await registersToday(s.schoolId, now, cls);
      return { ok: true, classCode: cls, date: today(now), marked: r.marked > 0, present: r.present, absent: r.absent, late: r.late };
    }
    case "aSummary": {
      const s = staffFor(c, i.schoolId, true); if (isFail(s)) return s;
      const a = await registersToday(s.schoolId, now);
      const n = nairobi(now); const dayKey = n.slice(0, 10), monthKey = n.slice(0, 7);
      const [ps, accs] = await Promise.all([
        db.collection(FEE_COL.payments).where("schoolId", "==", s.schoolId).where("monthKey", "==", monthKey).limit(3000).get(),
        db.collection(FEE_COL.accounts).where("schoolId", "==", s.schoolId).limit(3000).get(),
      ]);
      const paid = ps.docs.map((d) => d.data() as Rec).filter((p) => p.status === "success");
      return { ok: true, schoolName: s.schoolName, date: dayKey, attendance: { classesMarked: a.marked, present: a.present, absent: a.absent, late: a.late },
        fees: { collectedTodayMinor: paid.filter((p) => p.dayKey === dayKey).reduce((t, p) => t + Number(p.feeMinor), 0), collectedMonthMinor: paid.reduce((t, p) => t + Number(p.feeMinor), 0), owedMinor: accs.docs.reduce((t, d) => t + Number((d.data() as Rec).owedMinor ?? 0), 0) } };
    }
    case "aDefaulters": {
      const s = staffFor(c, i.schoolId, true); if (isFail(s)) return s;
      const accs = (await db.collection(FEE_COL.accounts).where("schoolId", "==", s.schoolId).limit(3000).get()).docs.map((d) => d.data() as Rec).filter((r) => Number(r.owedMinor) > 0).sort((x, y) => Number(y.owedMinor) - Number(x.owedMinor));
      return { ok: true, count: accs.length, top: accs.slice(0, 10).map((r) => ({ name: String(r.studentName), classCode: String(r.classCode), owedMinor: Number(r.owedMinor) })) };
    }
    case "aReceipts": {
      const s = staffFor(c, i.schoolId, true); if (isFail(s)) return s;
      const rows = (await db.collection(FEE_COL.payments).where("schoolId", "==", s.schoolId).where("status", "==", "success").limit(200).get()).docs.map((d) => d.data() as Rec).sort((x, y) => Number(y.paidAt) - Number(x.paidAt)).slice(0, 5);
      return { ok: true, payments: rows.map((r) => ({ receiptNo: r.receiptNo, feeMinor: r.feeMinor, paidAt: r.paidAt, studentId: r.studentId })) };
    }
    case "aPay": {
      const s = staffFor(c, i.schoolId, true); if (isFail(s)) return s;
      const adm = typeof i.admissionNo === "string" ? normaliseAdmissionNo(i.admissionNo) : "";
      const found = adm ? (await db.collection(FEE_COL.students).where("schoolId", "==", s.schoolId).where("admissionNo", "==", adm).limit(3).get()).docs.filter((d) => !(d.data() as Rec).archived) : [];
      if (found.length !== 1) return fail(found.length ? "AMBIGUOUS" : "STUDENT_NOT_FOUND", found.length ? "More than one student has that admission number. Please use the Register app." : "No student with that admission number.");
      const p = checkSafaricomPhone(i.payPhone); if (!p.ok) return fail("BAD_PHONE", p.message);
      const r = await startForStudent({ schoolId: s.schoolId, studentId: found[0].id, phone: p.e164, amountMinor: i.amountMinor, by: "admin" }, now);
      return r.ok ? { ...r, studentName: String((found[0].data() as Rec).name) } : r;
    }
    case "aLookup": {
      const s = staffFor(c, i.schoolId, true); if (isFail(s)) return s;
      const adm = typeof i.admissionNo === "string" ? normaliseAdmissionNo(i.admissionNo) : "";
      const found = adm ? (await db.collection(FEE_COL.students).where("schoolId", "==", s.schoolId).where("admissionNo", "==", adm).limit(3).get()).docs.filter((d) => !(d.data() as Rec).archived) : [];
      if (found.length !== 1) return fail(found.length ? "AMBIGUOUS" : "STUDENT_NOT_FOUND", found.length ? "More than one student has that admission number. Please use the Register app." : "No student with that admission number.");
      const st = found[0].data() as Rec;
      const owed = Number(((await db.doc(`${FEE_COL.accounts}/${s.schoolId}_${found[0].id}`).get()).data() as Rec | undefined)?.owedMinor ?? 0);
      return { ok: true, name: String(st.name ?? ""), classCode: String(st.classCode ?? ""), owedMinor: owed };
    }
    case "aStructures": {
      const s = staffFor(c, i.schoolId, true); if (isFail(s)) return s;
      const found = await structuresForClass(s.schoolId, String(i.classCode ?? ""));
      return { ok: true, terms: found.map((d) => (d.data() as StructureData).termKey) };
    }
    case "aStructureSms": {
      const s = staffFor(c, i.schoolId, true); if (isFail(s)) return s;
      return sendStructureSms({ schoolId: s.schoolId, classCode: String(i.classCode ?? ""), termKey: String(i.termKey ?? ""), requestedBy: s.uid });
    }
    case "tClasses": case "aClasses": {
      const s = staffFor(c, i.schoolId, action === "aClasses"); if (isFail(s)) return s;
      return { ok: true, classes: await classesOf(s) };
    }
    default: return fail("ACTION", "Unknown action.");
  }
}
const k0 = (c: Ctx, i: Rec) => ({ c, i });

async function classesOf(s: Staff): Promise<string[]> {
  if (s.role === "teacherAdmin" && s.assignedClasses.length) return s.assignedClasses;
  const cs = (await feeDb().doc(`classStructures/${s.schoolId}`).get()).data() as { classes?: string[] } | undefined;
  return cs?.classes ?? [];
}
function classAllowed(s: Staff, cls: unknown): string | Fail {
  if (typeof cls !== "string" || !cls) return fail("BAD_CLASS", "Choose a class.");
  if (s.role === "teacherAdmin" && s.assignedClasses.length && !s.assignedClasses.includes(cls)) return fail("FORBIDDEN", "That is not one of your classes.");
  return cls;
}
async function registersToday(schoolId: string, now: number, classCode?: string): Promise<{ marked: number; present: number; absent: number; late: number }> {
  let q = feeDb().collection("registers").where("schoolId", "==", schoolId).where("date", "==", today(now));
  if (classCode) q = q.where("classCode", "==", classCode);
  const rows = (await q.limit(200).get()).docs.map((d) => d.data() as Rec).filter((r) => r.locked === true);
  const sum = (f: string) => rows.reduce((n, r) => n + Number(r[f] ?? 0), 0);
  return { marked: rows.length, present: sum("present"), absent: sum("absent"), late: sum("late") };
}
async function statusFor(c: Ctx, reference: unknown): Promise<unknown> {
  if (typeof reference !== "string") return fail("NOT_FOUND", "Payment not found.");
  const p = (await feeDb().doc(`${FEE_COL.payments}/${reference}`).get()).data() as { studentId?: string } | undefined;
  if (!p || !(c.kids.some((k) => k.studentId === p.studentId) || c.staff.length)) return fail("NOT_FOUND", "Payment not found.");
  return paymentStatus(reference);
}
async function structureFor({ c, i }: { c: Ctx; i: Rec }, now: number): Promise<unknown> {
  const k = kidFor(c, i.studentId); if (isFail(k)) return k;
  const d = (await structuresForClass(k.schoolId, k.classCode))[0];
  if (!d) return fail("NO_STRUCTURE", "The school has not published fees for this class yet.");
  const s = d.data() as StructureData;
  let code = s.linkCode;
  if (!code || s.linkVer !== s.updatedAt) { code = await createDocLink({ kind: "structure", schoolId: k.schoolId, termKey: s.termKey, classCode: s.classCode, items: s.items, dueAt: s.dueAt }, now); await d.ref.update({ linkCode: code, linkVer: s.updatedAt ?? null }); }
  return { ok: true, termKey: s.termKey, classCode: k.classCode, items: s.items, dueAt: s.dueAt, totalMinor: s.items.reduce((n, x) => n + x.amountMinor, 0), link: docUrl(code) };
}
export { loadSchool };
