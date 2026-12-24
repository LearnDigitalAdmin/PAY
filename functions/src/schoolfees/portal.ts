/**
 * Callables behind the Pay website's school fees pages (/fees). The caller is whoever signed in with the phone code (`otp_phone`) or the
 * email code (`otp_email`). Nothing is trusted from the browser except which child / how much; who they are and which children and schools
 * they may see is looked up here:
 *   parent  automatic: the student's record has this phone number.  manual: linked below with school + child details.
 *   school  automatic: the school's admin or teacher account has this phone or email.
 */
import { CallableRequest, HttpsError, onCall } from "firebase-functions/v2/https";
import { REGION } from "../mychama/config";
import { BUNDLE_SECRETS } from "../secretsBundle";
import { deskDb } from "../desk/db";
import { checkSafaricomPhone } from "../phone/safaricom";
import { FEE_COL, feeDb } from "./db";
import { Kid, Staff, findKids, findStaff, variants } from "./bot";
import { checkPayCode } from "./payCode";
import { Charge, chargesToItems, normaliseAdmissionNo, paymentStatus, previewForStudent, rateOk, startForStudent } from "./service";
import { raiseFeeFlag } from "./flags";
import { createDocLink, docUrl } from "./docs";
import { normalisePhone } from "./notify";
import { totalOwedMinor } from "./ledger";

type Rec = Record<string, unknown>;
const OPTS = { region: REGION, memory: "256MiB" as const, timeoutSeconds: 30, maxInstances: 10, secrets: BUNDLE_SECRETS };
const MAX_LINKS = 12;

interface Who { uid: string; phone: string | null; email: string | null }
function who(req: CallableRequest<unknown>): Who {
  if (!req.auth) throw new HttpsError("unauthenticated", "Please sign in.");
  const t = req.auth.token as Rec;
  const phone = normalisePhone(t.otp_phone ?? t.phone_number);
  const email = typeof t.otp_email === "string" ? t.otp_email.toLowerCase() : null;
  if (!phone && !email) throw new HttpsError("permission-denied", "Please sign in with your phone number.");
  return { uid: req.auth.uid, phone, email };
}
const bad = (m: string): never => { throw new HttpsError("invalid-argument", m); };
const failOut = (r: { ok: false; code: string; message: string }): never => {
  throw new HttpsError(r.code === "RATE" ? "resource-exhausted" : "failed-precondition", r.message, { code: r.code });
};
const eatMonth = (ms: number): string => new Date(ms + 3 * 3_600_000).toISOString().slice(0, 7);

async function staffFor(w: Who): Promise<Staff[]> {
  const byPhone = w.phone ? await findStaff(w.phone) : [];
  const byEmail: Staff[] = [];
  if (w.email) {
    const snap = await feeDb().collection("users").where("email", "==", w.email).limit(5).get();
    for (const d of snap.docs) {
      const u = d.data() as Rec;
      if ((u.role === "schoolAdmin" || u.role === "teacherAdmin") && u.schoolId) byEmail.push({ uid: d.id, role: u.role as Staff["role"], schoolId: String(u.schoolId), schoolName: String(u.schoolName ?? ""), email: w.email, assignedClasses: Array.isArray(u.assignedClasses) ? (u.assignedClasses as string[]) : [], displayName: String(u.displayName ?? "") });
    }
  }
  const seen = new Set<string>();
  return [...byPhone, ...byEmail].filter((s) => (seen.has(s.uid) ? false : (seen.add(s.uid), true)));
}

interface LinkDoc { links?: Array<{ schoolId: string; studentId: string; via: string; at: number }> }
async function linkedKids(uid: string): Promise<Kid[]> {
  const l = (await deskDb().collection("feeLinks").doc(uid).get()).data() as LinkDoc | undefined;
  const out: Kid[] = [];
  for (const k of l?.links ?? []) {
    const [st, sc] = await Promise.all([feeDb().doc(`${FEE_COL.students}/${k.studentId}`).get(), feeDb().doc(`${FEE_COL.schools}/${k.schoolId}`).get()]);
    const s = st.data() as Rec | undefined;
    if (!s || s.archived || s.schoolId !== k.schoolId) continue;
    out.push({ studentId: k.studentId, name: String(s.name ?? ""), classCode: String(s.classCode ?? ""), schoolId: k.schoolId, schoolName: String((sc.data() as Rec | undefined)?.name ?? ""), admissionNo: String(s.admissionNo ?? "") });
  }
  return out;
}
async function myKids(w: Who): Promise<Array<Kid & { via: "phone" | "linked" }>> {
  const auto = w.phone ? await findKids(w.phone) : [];
  const linked = await linkedKids(w.uid);
  const seen = new Set(auto.map((k) => k.studentId));
  return [...auto.map((k) => ({ ...k, via: "phone" as const })), ...linked.filter((k) => !seen.has(k.studentId)).map((k) => ({ ...k, via: "linked" as const }))];
}
async function ownKid(w: Who, studentId: unknown): Promise<Kid> {
  const k = (await myKids(w)).find((x) => x.studentId === studentId);
  if (!k) throw new HttpsError("permission-denied", "That child is not linked to your account.");
  return k;
}

// ──────────────────────────────────────────────────────────────────────────────────────────── parent / payer
export const feeMe = onCall(OPTS, async (req: CallableRequest<unknown>) => {
  const w = who(req); const now = Date.now(); const db = feeDb();
  const [kids, staff] = await Promise.all([myKids(w), staffFor(w)]);
  const thisMonth = eatMonth(now); const monthEnd = Date.parse(`${thisMonth}-01T00:00:00+03:00`) + 32 * 86_400_000;
  const rows = await Promise.all(kids.map(async (k) => {
    const [acc, pays, rcs] = await Promise.all([
      db.doc(`${FEE_COL.accounts}/${k.schoolId}_${k.studentId}`).get(),
      db.collection(FEE_COL.payments).where("studentId", "==", k.studentId).limit(200).get(),
      db.collection(FEE_COL.receipts).where("studentId", "==", k.studentId).limit(30).get(),
    ]);
    const a = acc.data() as { charges?: Record<string, Charge>; creditMinor?: number } | undefined;
    const ok = pays.docs.map((d) => d.data() as Rec).filter((p) => p.status === "success" && p.schoolId === k.schoolId);
    const items = chargesToItems(a?.charges);
    const receipts = [];
    for (const d of rcs.docs.sort((x, y) => Number((y.data() as Rec).paidAt) - Number((x.data() as Rec).paidAt)).slice(0, 3)) {
      const r = d.data() as Rec; if (r.schoolId !== k.schoolId) continue;
      let code = r.linkCode as string | undefined;
      if (!code) { code = await createDocLink({ kind: "receipt", schoolId: k.schoolId, receiptNo: String(r.receiptNo) }); await d.ref.update({ linkCode: code }); }
      receipts.push({ receiptNo: r.receiptNo, amountMinor: r.amountMinor, paidAt: r.paidAt, link: docUrl(code) });
    }
    return { ...k, owedMinor: totalOwedMinor(items), dueByMonthEndMinor: items.filter((i) => i.dueAt < monthEnd).reduce((n, i) => n + i.balanceMinor, 0), creditMinor: a?.creditMinor ?? 0,
      paidMonthMinor: ok.filter((p) => p.monthKey === thisMonth).reduce((n, p) => n + Number(p.feeMinor), 0), paidTotalMinor: ok.reduce((n, p) => n + Number(p.feeMinor), 0), receipts };
  }));
  const sum = (f: (r: (typeof rows)[number]) => number) => rows.reduce((n, r) => n + f(r), 0);
  return { ok: true, phone: w.phone, children: rows, schools: staff.map((s) => ({ schoolId: s.schoolId, schoolName: s.schoolName, role: s.role })),
    totals: { owedMinor: sum((r) => r.owedMinor), dueByMonthEndMinor: sum((r) => r.dueByMonthEndMinor), paidMonthMinor: sum((r) => r.paidMonthMinor), paidTotalMinor: sum((r) => r.paidTotalMinor) } };
});

/** Find a school by the start of its name. Only schools that have switched on fee collection are listed; only name and id are returned. */
export const feeFindSchool = onCall(OPTS, async (req: CallableRequest<{ q?: string }>) => {
  const w = who(req);
  const q = String(req.data?.q ?? "").toLowerCase().trim();
  if (q.length < 3 || q.length > 40) bad("Type at least 3 letters of the school's name.");
  if (!(await rateOk(`find|${w.uid}`, 40, 3_600_000))) throw new HttpsError("resource-exhausted", "Too many searches. Please wait a bit.");
  const snap = await feeDb().collection("feeSchoolIndex").where("nameLower", ">=", q).where("nameLower", "<", q + "\uf8ff").limit(8).get();
  return { ok: true, schools: snap.docs.map((d) => ({ schoolId: d.id, name: String((d.data() as Rec).name ?? "") })) };
});

const firstKey = (s: string): string => (s.trim().split(/\s+/)[0] ?? "").toLowerCase().replace(/[^a-z\u00c0-\u024f]/g, "");

/**
 * Manual connection to a child. The school is picked by name search or typed pay code; the child by admission number OR by the parent
 * phone number the school has on record; and the child's first name must be typed. Exactly one match links; no match counts as a try;
 * several matches raise a Desk flag and link nothing.
 */
export const feeLinkChild = onCall(OPTS, async (req: CallableRequest<Rec>) => {
  const w = who(req); const d = req.data ?? {}; const db = feeDb();
  if (!(await rateOk(`link|${w.uid}`, 8, 3_600_000))) throw new HttpsError("resource-exhausted", "Too many tries. Please wait an hour and try again.");
  let schoolId = typeof d.schoolId === "string" ? d.schoolId : "";
  if (!schoolId && d.payCode) {
    const c = checkPayCode(d.payCode); if (!c.ok) bad("That school code is not valid.");
    schoolId = String(((await db.doc(`${FEE_COL.schoolCodes}/${(c as { code: string }).code}`).get()).data() as Rec | undefined)?.schoolId ?? "");
  }
  if (!schoolId) bad("Choose the school first.");
  const first = firstKey(String(d.firstName ?? "")); if (first.length < 2) bad("Type the child's first name.");
  const sc = (await db.doc(`${FEE_COL.schools}/${schoolId}`).get()).data() as Rec | undefined;
  const idx = (await db.doc(`feeSchoolIndex/${schoolId}`).get()).exists;
  if (!sc || !idx) throw new HttpsError("failed-precondition", "That school is not collecting fees here yet.");

  let found: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  let via = "admission";
  if (typeof d.admissionNo === "string" && d.admissionNo.trim()) {
    found = (await db.collection(FEE_COL.students).where("schoolId", "==", schoolId).where("admissionNo", "==", normaliseAdmissionNo(d.admissionNo)).limit(3).get()).docs;
  } else {
    via = "parent_phone";
    const p = normalisePhone(d.parentPhone); if (!p) bad("Type the parent's phone number as the school has it, or the admission number.");
    const [a, b] = await Promise.all([db.collection(FEE_COL.students).where("schoolId", "==", schoolId).where("parentPhone", "in", variants(p as string)).limit(20).get(), db.collection(FEE_COL.students).where("schoolId", "==", schoolId).where("parentWhatsApp", "in", variants(p as string)).limit(20).get()]);
    found = [...new Map([...a.docs, ...b.docs].map((x) => [x.id, x])).values()];
  }
  const match = found.filter((s) => !(s.data() as Rec).archived && firstKey(String((s.data() as Rec).name ?? "")) === first);
  if (match.length === 0) throw new HttpsError("not-found", "We could not match those details. Check the admission number (or phone) and the child's first name.");
  if (match.length > 1) {
    await raiseFeeFlag({ kind: "student_not_unique", admissionNoEntered: String(d.admissionNo ?? ""), payerPhone: w.phone ?? undefined, schools: [{ schoolId, name: String(sc.name ?? schoolId), supportAgents: sc.supportAgents as Record<string, unknown> | undefined }] });
    throw new HttpsError("failed-precondition", "We need to verify this child. A Desk agent will contact you. No details were shared.", { code: "FLAGGED" });
  }
  const studentId = match[0].id;
  const ref = deskDb().collection("feeLinks").doc(w.uid);
  await deskDb().runTransaction(async (tx) => {
    const cur = ((await tx.get(ref)).data() as LinkDoc | undefined)?.links ?? [];
    if (cur.some((l) => l.studentId === studentId)) return;
    if (cur.length >= MAX_LINKS) throw new HttpsError("resource-exhausted", "You have linked the most children allowed. Remove one first.");
    tx.set(ref, { links: [...cur, { schoolId, studentId, via, at: Date.now() }] });
  });
  return { ok: true, studentId, name: String((match[0].data() as Rec).name ?? "").split(/\s+/)[0] };
});

export const feeUnlinkChild = onCall(OPTS, async (req: CallableRequest<{ studentId?: string }>) => {
  const w = who(req); const ref = deskDb().collection("feeLinks").doc(w.uid);
  await deskDb().runTransaction(async (tx) => {
    const cur = ((await tx.get(ref)).data() as LinkDoc | undefined)?.links ?? [];
    tx.set(ref, { links: cur.filter((l) => l.studentId !== req.data?.studentId) });
  });
  return { ok: true };
});

export const feeQuoteChild = onCall(OPTS, async (req: CallableRequest<{ studentId?: string; amountMinor?: number }>) => {
  const w = who(req); const k = await ownKid(w, req.data?.studentId);
  const q = await previewForStudent({ schoolId: k.schoolId, studentId: k.studentId, amountMinor: req.data?.amountMinor });
  return q.ok ? q : failOut(q);
});

export const feePayChild = onCall({ ...OPTS, timeoutSeconds: 60 }, async (req: CallableRequest<{ studentId?: string; amountMinor?: number; payPhone?: string }>) => {
  const w = who(req); const k = await ownKid(w, req.data?.studentId);
  const p = checkSafaricomPhone(req.data?.payPhone); if (!p.ok) bad(p.message);
  const r = await startForStudent({ schoolId: k.schoolId, studentId: k.studentId, phone: (p as { e164: string }).e164, amountMinor: req.data?.amountMinor, by: "parent" });
  return r.ok ? r : failOut(r);
});

export const feePayStatus = onCall(OPTS, async (req: CallableRequest<{ reference?: string }>) => {
  const w = who(req); const kids = await myKids(w);
  const p = (await feeDb().doc(`${FEE_COL.payments}/${String(req.data?.reference ?? "")}`).get()).data() as Rec | undefined;
  if (!p || !kids.some((k) => k.studentId === p.studentId)) throw new HttpsError("not-found", "Payment not found.");
  const s = await paymentStatus(String(req.data?.reference));
  if (!s.ok) return failOut(s);
  let link: string | null = null;
  if (s.status === "success" && s.receiptNo) {
    const rd = feeDb().doc(`${FEE_COL.receipts}/${s.receiptNo}`); const r = (await rd.get()).data() as Rec | undefined;
    if (r) { let code = r.linkCode as string | undefined; if (!code) { code = await createDocLink({ kind: "receipt", schoolId: String(r.schoolId), receiptNo: s.receiptNo }); await rd.update({ linkCode: code }); } link = docUrl(code); }
  }
  return { ok: true, status: s.status, receiptNo: s.receiptNo, link };
});

// ──────────────────────────────────────────────────────────────────────────────────────────── school side
export const feeSchoolOverview = onCall({ ...OPTS, memory: "512MiB" }, async (req: CallableRequest<{ schoolId?: string }>) => {
  const w = who(req); const now = Date.now(); const db = feeDb();
  const me = (await staffFor(w)).find((s) => s.schoolId === req.data?.schoolId);
  if (!me) throw new HttpsError("permission-denied", "You are not allowed to see that school.");
  const admin = me.role === "schoolAdmin";
  const day = new Date(now + 3 * 3_600_000).toISOString().slice(0, 10), month = day.slice(0, 7);
  const [accs, pays, settings, settle] = await Promise.all([
    db.collection(FEE_COL.accounts).where("schoolId", "==", me.schoolId).limit(3000).get(),
    admin ? db.collection(FEE_COL.payments).where("schoolId", "==", me.schoolId).where("status", "==", "success").limit(3000).get() : Promise.resolve(null),
    db.doc(`${FEE_COL.settings}/${me.schoolId}`).get(), db.doc(`${FEE_COL.settlement}/${me.schoolId}`).get(),
  ]);
  let rows = accs.docs.map((d) => d.data() as Rec);
  if (!admin && me.assignedClasses.length) rows = rows.filter((r) => me.assignedClasses.includes(String(r.classCode)));
  const byClass = new Map<string, { owed: number; owing: number; n: number }>();
  for (const r of rows) { const c = String(r.classCode); const x = byClass.get(c) ?? { owed: 0, owing: 0, n: 0 }; x.n++; x.owed += Number(r.owedMinor ?? 0); if (Number(r.owedMinor) > 0) x.owing++; byClass.set(c, x); }
  const paid = (pays?.docs ?? []).map((d) => d.data() as Rec).sort((a, b) => Number(b.paidAt) - Number(a.paidAt));
  const names = new Map(accs.docs.map((d) => [String((d.data() as Rec).studentId), String((d.data() as Rec).studentName)]));
  const st = settings.data() as Rec | undefined; const sl = settle.data() as Rec | undefined;
  return {
    ok: true, role: me.role, schoolName: me.schoolName,
    collecting: admin ? { costChosen: Number.isInteger(st?.parentSharePct), payCode: st?.payCode ?? null, settlement: sl?.status ?? "none" } : null,
    totals: { students: rows.length, owing: rows.filter((r) => Number(r.owedMinor) > 0).length, owedMinor: rows.reduce((n, r) => n + Number(r.owedMinor ?? 0), 0),
      collectedTodayMinor: paid.filter((p) => p.dayKey === day).reduce((n, p) => n + Number(p.feeMinor), 0), collectedMonthMinor: paid.filter((p) => p.monthKey === month).reduce((n, p) => n + Number(p.feeMinor), 0), collectedTotalMinor: paid.reduce((n, p) => n + Number(p.feeMinor), 0) },
    classes: [...byClass.entries()].map(([classCode, x]) => ({ classCode, students: x.n, owing: x.owing, owedMinor: x.owed })).sort((a, b) => b.owedMinor - a.owedMinor).slice(0, 30),
    recent: paid.slice(0, 10).map((p) => ({ receiptNo: p.receiptNo, feeMinor: p.feeMinor, paidAt: p.paidAt, student: names.get(String(p.studentId)) ?? "" })),
  };
});
