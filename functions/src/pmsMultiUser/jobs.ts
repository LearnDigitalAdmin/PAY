// Scheduler jobs (registered ONLY in scheduler/registry.ts; see docs/scheduler/HUB.md). All idempotent and safe to re-run.
import * as admin from "firebase-admin";
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import { JOB_QUEUE } from "../scheduler/jobOptions";
import { BUNDLE_SECRETS } from "../secretsBundle";
import { plotDb } from "../mychama/config";
import { resumeStalledFanouts } from "./fanout";
import { auditEntry } from "./audit";
import { notificationSet, notifyOnce, officeAudience, ownerAuthUid, phoneOf, sendSms } from "./notify";
import { computeRollups } from "./rollup";
import { MEMBER_COLLECTIONS } from "./claims";
import { HO_OFFICE_ID, type PmsMember, type StaffPay, type SyncConflict } from "./types";

const HOUR = 3_600_000;
/** Kenya has no DST: Nairobi is UTC+3 all year. */
export const nairobi = (ms = Date.now()): { date: string; month: string; day: number } => { const d = new Date(ms + 3 * HOUR).toISOString(); return { date: d.slice(0, 10), month: d.slice(0, 7), day: Number(d.slice(8, 10)) }; };
const prevMonth = (m: string): string => { const [y, mo] = m.split("-").map(Number); return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, "0")}`; };

// ---- nag ladder (contract 8.4) ------------------------------------------------------------------------------------------
export interface NagAction { type: "sms" | "notify"; to: "officeAdmin" | "owner" | "both"; text?: string; id?: string }
export interface NagResult { nag: SyncConflict["nag"]; actions: NagAction[] }
/**
 * Contract 8.4:  +0h  persistent in-app notification (office admin + owner), created with the conflict (recreated here if a client made it)
 *                +4h  SMS to the office admin (the owner when the conflict is at HO)
 *                +24h escalate, nag.level 1: notification + SMS to the owner
 *                +72h nag.level 2: a daily SMS to owner and office admin until resolved
 * One call performs every rung that is due and not yet done, so a late or missed run catches up; the daily rung fires at most once per 24 h.
 * A rung is "done" when its marker is set: smsAdmin = count>0, escalate = level>=1, daily = level 2 with lastAt.
 */
export function nagStep(c: Pick<SyncConflict, "createdAt" | "nag" | "invoiceKey">, nowMs: number): NagResult {
  const age = nowMs - Date.parse(c.createdAt);
  const nag = { ...(c.nag ?? { count: 0, lastAt: null, level: 0, escalatedAt: null }) };
  const actions: NagAction[] = [];
  const at = new Date(nowMs).toISOString();
  if (nag.count === 0 && nag.level === 0) actions.push({ type: "notify", to: "both" });
  if (age >= 4 * HOUR && nag.count === 0 && nag.level === 0) {
    actions.push({ type: "sms", to: "officeAdmin", text: `Plot Yangu: a payment conflict on ${c.invoiceKey} needs your decision. Open Logs to resolve it.` });
    nag.count++; nag.lastAt = at;
  }
  if (age >= 24 * HOUR && nag.level < 1) {
    actions.push({ type: "notify", to: "owner", id: "esc" }, { type: "sms", to: "owner", text: `Plot Yangu: a payment conflict on ${c.invoiceKey} has been open over 24 hours. Please decide it in Logs.` });
    nag.level = 1; nag.escalatedAt = at; nag.count++; nag.lastAt = at;
  }
  if (age >= 72 * HOUR && (nag.level < 2 || !nag.lastAt || nowMs - Date.parse(nag.lastAt) >= 24 * HOUR) && !(nag.level === 1 && nag.lastAt === at)) {
    actions.push({ type: "sms", to: "both", text: `Plot Yangu reminder: the payment conflict on ${c.invoiceKey} has been open ${Math.floor(age / (24 * HOUR))} days. Please decide it in Logs.` });
    nag.level = 2; nag.count++; nag.lastAt = at;
  }
  return { nag, actions };
}

export async function runConflictNag(db: admin.firestore.Firestore, nowMs = Date.now()): Promise<{ checked: number; changed: number }> {
  const open = await db.collectionGroup("syncConflicts").where("status", "==", "open").limit(500).get();   // needs the syncConflicts collection-group index (DEPLOY_MULTIUSER.md)
  const roots = new Map<string, Record<string, any>>();
  let changed = 0;
  for (const d of open.docs) {
    try {
      const rootId = d.ref.parent.parent?.id; if (!rootId) continue;
      if (!roots.has(rootId)) roots.set(rootId, (await db.doc(`users/${rootId}`).get()).data() ?? {});
      const root = roots.get(rootId)!;
      const c = d.data() as SyncConflict;
      const { nag, actions } = nagStep(c, nowMs);
      if (!actions.length) continue;
      const aud = await officeAudience(db, rootId, root, c.officeId);
      const adminUid = aud.officeAdmin ?? aud.owner;
      const target = (t: NagAction["to"]) => (t === "owner" ? [aud.owner] : t === "officeAdmin" ? [adminUid] : [...new Set([aud.owner, adminUid])]);
      for (const a of actions) for (const uid of target(a.to)) {
        if (a.type === "notify") {
          await notifyOnce(db, rootId, a.id === "esc" ? `cfx_${c.id}_${uid}` : `cf_${c.id}_${uid}`, {
            toUid: uid, kind: a.id === "esc" ? "conflict_escalated" : "conflict", title: a.id === "esc" ? "Payment conflict escalated: open over 24 hours" : "Payment conflict needs a decision",
            body: `Two different records exist for ${c.invoiceKey}. Decide which one stands.`, link: `/logs?conflict=${c.id}`, persistent: true });
        } else { const phone = await phoneOf(db, uid); if (phone) await sendSms(phone, a.text!, { product: "pms-conflict-nag", ref: `${rootId}/${c.id}` }); }
      }
      await d.ref.update({ nag });
      changed++;
    } catch (e) { console.error("conflict nag", d.ref.path, (e as Error).message); }
  }
  await resumeStalledFanouts(db).catch((e) => console.error("resumeStalledFanouts", (e as Error).message));   // hourly safety net for half-finished fan-outs
  return { checked: open.size, changed };
}

export const jobPmsConflictNag = onTaskDispatched({ ...JOB_QUEUE, timeoutSeconds: 540, memory: "512MiB", secrets: BUNDLE_SECRETS }, async () => { console.log("jobPmsConflictNag", await runConflictNag(plotDb())); });

// ---- salary accrual -----------------------------------------------------------------------------------------------------
export const salaryDocId = (uid: string, month: string): string => `salary:${uid}:${month}`;

export async function runSalaryAccrual(db: admin.firestore.Firestore, nowMs = Date.now()): Promise<{ posted: number }> {
  const { date, month, day } = nairobi(nowMs);
  let posted = 0; let last: admin.firestore.QueryDocumentSnapshot | undefined;
  for (;;) {
    let q = db.collectionGroup("staffPay").limit(300);
    if (last) q = q.startAfter(last);
    const s = await q.get();
    for (const d of s.docs) {
      try {
        const pay = d.data() as StaffPay; const rootId = d.ref.parent.parent?.id;
        if (!rootId || d.ref.parent.id !== "staffPay" || !(pay.amount > 0)) continue;
        if (day < pay.payDay) continue;   // `>=` so a missed day is caught up the next time; the deterministic id keeps it to one row per month
        if (pay.startDate > date || (pay.endDate && pay.endDate < `${month}-${String(pay.payDay).padStart(2, "0")}`)) continue;
        const f = (await Promise.all(MEMBER_COLLECTIONS.map((c) => db.doc(`${c}/${pay.memberUid}`).get()))).find((x) => x.exists);
        const m = f?.data() as PmsMember | undefined;
        if (!m || m.rootId !== rootId || m.status !== "active") continue;
        const at = new Date(nowMs).toISOString();
        const id = salaryDocId(pay.memberUid, month);
        try {
          await db.doc(`users/${rootId}/businessExpenses/${id}`).create({
            uid: id, userId: rootId, propertyId: null, month, description: `Salary: ${m.name}`, amount: pay.amount, category: "salary", isRecurring: false, endsMonth: null, notes: "", deleted: false,
            officeId: pay.costCentre === "ho" ? HO_OFFICE_ID : pay.officeId, costCentre: pay.costCentre, memberUid: pay.memberUid, source: "salary-accrual", updatedAt: at, lastSyncTime: admin.firestore.FieldValue.serverTimestamp(),
          });
          posted++;
        } catch (e: any) { if (e?.code !== 6) throw e; }   // 6 = already posted
      } catch (e) { console.error("salary accrual", d.ref.path, (e as Error).message); }
    }
    if (s.size < 300) break; last = s.docs[s.size - 1];
  }
  return { posted };
}
export const jobPmsSalaryAccrual = onTaskDispatched({ ...JOB_QUEUE, timeoutSeconds: 540, memory: "512MiB" }, async () => { console.log("jobPmsSalaryAccrual", await runSalaryAccrual(plotDb())); });

// ---- rollup -------------------------------------------------------------------------------------------------------------
export async function rollupRoot(db: admin.firestore.Firestore, rootId: string, months: string[], nowMs = Date.now()): Promise<void> {
  const root = (await db.doc(`users/${rootId}`).get()).data() ?? {};
  const col = (n: string) => db.collection(`users/${rootId}/${n}`);
  const [props, tenants, invoices, expenses, conflicts, offices, officers, agents] = await Promise.all([
    col("properties").get(), col("tenants").get(), col("invoices").get(), col("businessExpenses").where("month", "in", months).get(),
    col("syncConflicts").where("status", "==", "open").get(), col("offices").get(),
    db.collection("pms_officers").where("rootId", "==", rootId).get(), db.collection("pms_agents").where("rootId", "==", rootId).get(),
  ]);
  void officers;
  const propertyRows = await Promise.all(props.docs.map(async (p) => ({ id: Number(p.id), officeId: String(p.data().officeId || HO_OFFICE_ID), assignedAgentUids: (p.data().assignedAgentUids ?? []).map(String), commissionRate: Number(p.data().agentCommissionRate ?? p.data().commissionRate) || 0, units: (await p.ref.collection("units").count().get()).data().count })));
  const txns = await db.collection("transactions").where("agentId", "==", rootId).where("billingMonth", "in", months).get();
  const at = new Date(nowMs).toISOString();
  for (const period of months) {
    const r = computeRollups({
      period, today: nairobi(nowMs).date, isAgency: root.accountType === "agency", offices: offices.docs.filter((o) => o.data().status !== "closed").map((o) => o.id),
      agentUids: agents.docs.filter((a) => a.data().status !== "removed").map((a) => a.id), agentOffice: Object.fromEntries(agents.docs.map((a) => [a.id, String(a.data().officeId || HO_OFFICE_ID)])), properties: propertyRows,
      tenants: tenants.docs.map((t) => ({ propertyId: Number(t.data().propertyId), isActive: t.data().isActive !== false })),
      invoices: invoices.docs.map((v) => ({ id: Number(v.id), propertyId: Number(v.data().propertyId), billingMonth: String(v.data().billingMonth ?? ""), totalAmount: Number(v.data().totalAmount) || 0, amountPaid: Number(v.data().amountPaid) || 0, dueDate: v.data().dueDate ?? null, isPaid: v.data().isPaid === true })),
      txns: txns.docs.map((t) => ({ invoiceId: Number(t.data().invoiceId), billingMonth: String(t.data().billingMonth), collectionCost: (Number(t.data().collectionCostMinor) || 0) / 100, status: String(t.data().status) })),
      expenses: expenses.docs.filter((e) => e.data().deleted !== true).map((e) => ({ uid: String(e.data().uid ?? e.id), month: String(e.data().month), amount: Number(e.data().amount) || 0, category: String(e.data().category), propertyId: e.data().propertyId ?? null, officeId: e.data().officeId ?? null })),
      conflicts: conflicts.docs.map((c) => ({ officeId: String(c.data().officeId || HO_OFFICE_ID), propertyId: Number(c.data().propertyId) })),
    }, at);
    const base = `users/${rootId}/rollups/${period}`;
    let b = db.batch(); let n = 0;
    b.set(db.doc(base), { period, generatedAt: at }); n++;
    for (const [sub, list] of [["offices", r.offices], ["agents", r.agents]] as const) for (const x of list) { b.set(db.doc(`${base}/${sub}/${x.subjectId}`), x); if (++n >= 400) { await b.commit(); b = db.batch(); n = 0; } }
    await b.commit();
  }
}

export async function rollupRoots(db: admin.firestore.Firestore): Promise<string[]> {
  const ids = new Set<string>();
  for (const d of (await db.collection("users").where("accountType", "==", "agency").select().get()).docs) ids.add(d.id);
  for (const c of MEMBER_COLLECTIONS) for (const d of (await db.collection(c).select("rootId").get()).docs) if (d.data().rootId) ids.add(String(d.data().rootId));
  return [...ids];
}

/** 02:30 Nairobi nightly, or on demand with `runNow: ["jobPmsRollup"]` in schedulerConfig/hub. Stops cleanly before the deadline; the next run continues. */
export const jobPmsRollup = onTaskDispatched({ ...JOB_QUEUE, timeoutSeconds: 540, memory: "1GiB" }, async () => {
  const db = plotDb(); const t0 = Date.now(); const cur = nairobi().month; let done = 0;
  for (const rootId of await rollupRoots(db)) {
    if (Date.now() - t0 > 480_000) { console.warn(`jobPmsRollup: out of time after ${done} accounts`); break; }
    try { await rollupRoot(db, rootId, [cur, prevMonth(cur)]); done++; } catch (e) { console.error("rollup", rootId, (e as Error).message); }
  }
  console.log("jobPmsRollup done", done);
});

// ---- stale invites ------------------------------------------------------------------------------------------------------
export async function runStaleInvites(db: admin.firestore.Firestore, nowMs = Date.now()): Promise<{ marked: number }> {
  const cutoff = new Date(nowMs - 14 * 24 * HOUR).toISOString(); let marked = 0;
  for (const c of MEMBER_COLLECTIONS) {
    const s = await db.collection(c).where("status", "==", "invited").get();
    for (const d of s.docs) {
      const m = d.data() as PmsMember & { staleInviteAt?: string };
      if (m.createdAt >= cutoff || m.staleInviteAt) continue;
      const at = new Date(nowMs).toISOString();
      await d.ref.update({ staleInviteAt: at });
      const root = (await db.doc(`users/${m.rootId}`).get()).data() ?? {};
      const to = m.invitedBy?.uid || ownerAuthUid(m.rootId, root);
      const n = notificationSet(db, m.rootId, `stale_${m.uid}`, { toUid: to, kind: "general", title: "Invite never used", body: `${m.name} was invited over 14 days ago and has not signed in. Resend the details or remove them.`, link: `/team/${m.uid}`, persistent: false });
      await n.ref.set(n.data, { merge: true });
      const a = auditEntry(db, m.rootId, { actor: { uid: "system", role: "owner", officeId: HO_OFFICE_ID }, officeId: m.officeId, action: "member.invite.stale", entity: { kind: "member", id: m.uid }, summary: `Invite for ${m.name} is older than 14 days and never activated`, id: `stale_${m.uid}` });
      await a.ref.set(a.data, { merge: true });
      marked++;
    }
  }
  return { marked };
}
export const jobPmsStaleInvites = onTaskDispatched({ ...JOB_QUEUE, timeoutSeconds: 300, memory: "256MiB" }, async () => { console.log("jobPmsStaleInvites", await runStaleInvites(plotDb())); });
