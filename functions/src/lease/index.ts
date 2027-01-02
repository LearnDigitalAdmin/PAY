// Lease management (tenancy agreements). PMS generates the PDF on the device (pdf-lib, offline, free) and sends the bytes here;
// this file owns the record, the short link, SMS, expiry/reminders and the tenant's requests.
//   pmsLease   (staff)   save | issue | list | get | extend | renew | terminate | requests | decide
//   payLease   (tenant)  mine | request(renew|extend|moveout)   - identified by the verified phone on the OTP sign-in
//   leaseLink  (public)  pay.samuhia.co.ke/l/<code>  -> streams the PDF (hosting rewrite, us-central1)
//   jobLeaseReminders    daily 08:00 Nairobi: expire + SMS tenant and agent/landlord at 60 / 30 / 7 days
// Collections (top level, admin-only; no client rules needed): pmsLeases, pmsLeaseRequests, leaseLinks.
import { docFileName, dispositionName } from "./fileName";
import { docId, orgKey, partyLink, registerSignDoc, setupLink } from "../signing/store";
import { autoSign } from "../signing/auto";
import { staffSigner } from "../signing/staff";
import * as admin from "firebase-admin";
import { randomInt } from "crypto";
import { HttpsError, onCall, onRequest } from "firebase-functions/v2/https";
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import { REGION, normalizeKePhone, plotDb } from "../mychama/config";
import { JOB_QUEUE } from "../scheduler/jobOptions";
import { BUNDLE_SECRETS } from "../secretsBundle";
import { auditEntry } from "../pmsMultiUser/audit";
import { actorRef, forbidden, requireRole, resolveActor, str, type Actor } from "../pmsMultiUser/authz";
import { notifyOnce, nowIso, ownerAuthUid, phoneOf, refundTokens, reserveTokens, sendSms } from "../pmsMultiUser/notify";
import { HO_OFFICE_ID } from "../pmsMultiUser/types";

const LEASES = "pmsLeases", REQUESTS = "pmsLeaseRequests", LINKS = "leaseLinks";
const LINK_BASE = (process.env.LEASE_LINK_BASE || "https://pay.samuhia.co.ke/l").replace(/\/+$/, "");
const PAY_URL = process.env.PAY_APP_URL || "https://pay.samuhia.co.ke";
export const REMINDER_DAYS = [60, 30, 7];
const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const STAFF = ["owner", "office_admin", "manager", "agent"] as const;

// ---- pure helpers (unit-testable) -----------------------------------------------------------------------------------------
export const todayNairobi = (ms = Date.now()): string => new Date(ms + 3 * 3600e3).toISOString().slice(0, 10);
export const daysUntil = (end: string, today = todayNairobi()): number => Math.round((Date.parse(end) - Date.parse(today)) / 864e5);
export function addMonths(d: string, n: number): string {
  const t = new Date(d + "T00:00:00Z"); const day = t.getUTCDate();
  t.setUTCDate(1); t.setUTCMonth(t.getUTCMonth() + n);
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(day, last)); return t.toISOString().slice(0, 10);
}
export const addDays = (d: string, n: number): string => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
/** Smallest reminder threshold the lease has reached and not yet had, or null. Marks every threshold >= days as done. */
export function dueReminder(days: number, sent: number[]): { send: number | null; sentAll: number[] } {
  const reached = REMINDER_DAYS.filter((t) => days <= t);
  const fresh = reached.filter((t) => !sent.includes(t));
  return { send: fresh.length ? Math.min(...fresh) : null, sentAll: [...new Set([...sent, ...reached])].sort((a, b) => b - a) };
}
const smsCredits = (m: string): number => Math.max(1, Math.ceil(m.length / 144));
const first = (n: string): string => (String(n || "").trim().split(/\s+/)[0] || "there").slice(0, 20);
const money = (n: unknown): number => { const v = Number(n); if (!Number.isFinite(v) || v < 0 || v > 1e9) throw new HttpsError("invalid-argument", "Invalid amount."); return Math.round(v * 100) / 100; };
const dateStr = (v: unknown, f: string): string => { const s = String(v ?? ""); if (!DATE.test(s) || Number.isNaN(Date.parse(s))) throw new HttpsError("invalid-argument", `${f} must be YYYY-MM-DD`); return s; };
const newCode = (): string => Array.from({ length: 7 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");

interface Clause { id: string; title: string; text: string; enabled: boolean; custom?: boolean }
/** Unit condition report (Schedule 1 of the agreement): checklist rows + meters + keys, all length-limited. */
function cleanCondition(v: unknown): Record<string, unknown> | null {
  if (!v || typeof v !== "object") return null; const c = v as Record<string, any>;
  const items = (Array.isArray(c.items) ? c.items : []).slice(0, 80).map((i: Record<string, unknown>) => ({
    area: String(i?.area ?? "").slice(0, 60), item: String(i?.item ?? "").slice(0, 80), notes: String(i?.notes ?? "").slice(0, 200),
    condition: ["good", "fair", "poor", "na"].includes(String(i?.condition)) ? String(i.condition) : "",
  }));
  return { items, waterMeter: String(c.waterMeter ?? "").slice(0, 30), powerMeter: String(c.powerMeter ?? "").slice(0, 30), keys: Math.min(50, Math.max(0, Number(c.keys) || 0)), notes: String(c.notes ?? "").slice(0, 600), recordedAt: /^\d{4}-\d{2}-\d{2}$/.test(String(c.recordedAt)) ? String(c.recordedAt) : null };
}
function cleanClauses(v: unknown): Clause[] {
  if (!Array.isArray(v) || v.length > 60) throw new HttpsError("invalid-argument", "clauses: up to 60 items.");
  return v.map((c: any, i) => ({ id: String(c?.id ?? `c${i}`).slice(0, 40), title: str(String(c?.title ?? ""), "clause title", 120), text: String(c?.text ?? "").slice(0, 4000), enabled: c?.enabled !== false, ...(c?.custom ? { custom: true } : {}) }));
}

type Lease = Record<string, any>;
const col = (db: admin.firestore.Firestore, n: string) => db.collection(n);

async function loadLease(db: admin.firestore.Firestore, a: Actor, id: string): Promise<{ ref: admin.firestore.DocumentReference; l: Lease }> {
  const ref = db.doc(`${LEASES}/${str(id, "id", 60)}`); const s = await ref.get(); const l = s.data();
  if (!s.exists || !l || l.rootId !== a.rootId) throw new HttpsError("not-found", "Lease not found.");
  if (a.role !== "owner" && a.officeId !== l.officeId) throw forbidden();
  return { ref, l };
}
const audit = (db: admin.firestore.Firestore, a: Actor, officeId: string, action: string, id: string, summary: string) =>
  auditEntry(db, a.rootId, { actor: actorRef(a), officeId, action, entity: { kind: "lease", id } as any, summary } as any);
const publicLease = (l: Lease) => ({ ...l, link: l.shortCode ? `${LINK_BASE}/${l.shortCode}` : null });

async function staffPhones(db: admin.firestore.Firestore, l: Lease): Promise<string[]> {
  const root = (await db.doc(`users/${l.rootId}`).get()).data() ?? {};
  const uids = [...new Set([l.createdBy?.uid, ownerAuthUid(l.rootId, root)].filter(Boolean))] as string[];
  const out: string[] = [];
  for (const u of uids) { const p = await phoneOf(db, u).catch(() => ""); if (p) out.push(p); }
  if (!out.length && root.phone) out.push(String(root.phone));
  return [...new Set(out)];
}
/** Charge the account's SMS pool for the tenant message; refund when the gateway refuses. Never throws. */
async function smsTenant(db: admin.firestore.Firestore, l: Lease, text: string): Promise<boolean> {
  const n = smsCredits(text);
  if (!(await reserveTokens(db, l.rootId, l.officeId, n))) return false;
  const ok = await sendSms(l.tenantPhone, text, { product: "lease", ref: l.id });
  if (!ok) await refundTokens(db, l.rootId, l.officeId, n);
  return ok;
}
async function smsStaff(db: admin.firestore.Firestore, l: Lease, text: string): Promise<void> {
  for (const p of await staffPhones(db, l)) await sendSms(p, text, { product: "lease", ref: l.id });
}
const notifyOwner = async (db: admin.firestore.Firestore, l: Lease, id: string, title: string, body: string) => {
  const root = (await db.doc(`users/${l.rootId}`).get()).data() ?? {};
  await notifyOnce(db, l.rootId, id, { toUid: ownerAuthUid(l.rootId, root), kind: "general", title, body, link: `/leases?lease=${l.id}`, persistent: false });
};

// ---- staff API -----------------------------------------------------------------------------------------------------------
export const pmsLease = onCall({ region: REGION, memory: "512MiB", timeoutSeconds: 120, maxInstances: 10, cors: true, secrets: BUNDLE_SECRETS },
  async (req): Promise<Record<string, unknown>> => {
    const db = plotDb(); const a = await resolveActor(db, req.auth); requireRole(a, ...STAFF);
    const d = (req.data ?? {}) as Record<string, any>; const op = String(d.op ?? "");

    if (op === "save") {
      const x = (d.lease ?? {}) as Record<string, any>;
      const tid = str(String(x.tenantId ?? ""), "tenantId", 40);
      const t = (await db.doc(`users/${a.rootId}/tenants/${tid}`).get()).data();
      if (!t || t.deleted === true) throw new HttpsError("not-found", "Tenant not found.");
      const officeId = String(t.officeId || HO_OFFICE_ID);
      if (a.role !== "owner" && a.officeId !== officeId) throw forbidden();
      const tenantPhone = normalizeKePhone(String(t.phone ?? ""));
      if (!tenantPhone) throw new HttpsError("failed-precondition", "Tenant has no valid phone number.");
      const startDate = dateStr(x.startDate, "startDate"), endDate = dateStr(x.endDate, "endDate");
      if (endDate <= startDate) throw new HttpsError("invalid-argument", "End date must be after start date.");
      const at = nowIso();
      const body = {
        rootId: a.rootId, officeId, tenantId: tid, propertyId: String(x.propertyId ?? t.propertyId ?? ""), unitNumber: String(x.unitNumber ?? t.unitNumber ?? "").slice(0, 40),
        tenantName: String(t.name ?? "").slice(0, 120), tenantPhone, tenantIdNo: String(x.tenantIdNo ?? "").slice(0, 30),
        landlordName: String(x.landlordName ?? "").slice(0, 120), landlordPhone: String(x.landlordPhone ?? "").slice(0, 20),
        propertyName: String(x.propertyName ?? "").slice(0, 120), premises: String(x.premises ?? "").slice(0, 300),
        startDate, endDate, rent: money(x.rent), deposit: money(x.deposit ?? 0), dueDay: Math.min(28, Math.max(1, Number(x.dueDay) || 5)), noticeDays: Math.min(180, Math.max(0, Number(x.noticeDays) || 30)),
        clauses: cleanClauses(x.clauses), condition: cleanCondition(x.condition), charges: String(x.charges ?? "").slice(0, 900), updatedAt: at,
      };
      let id = String(x.id ?? "");
      if (id) {
        const { ref, l } = await loadLease(db, a, id);
        if (["terminated", "renewed"].includes(l.status)) throw new HttpsError("failed-precondition", `A ${l.status} lease cannot be edited.`);
        await ref.update({ ...body, ...(l.shortCode ? { pdfStale: true } : {}) });
      } else {
        id = col(db, LEASES).doc().id;
        await db.doc(`${LEASES}/${id}`).set({ id, status: "draft", createdBy: actorRef(a), createdAt: at, remindersSent: [], ...(x.renewsLeaseId ? { renewsLeaseId: String(x.renewsLeaseId) } : {}), ...body });
      }
      const au = audit(db, a, officeId, "lease.save", id, `Lease ${id} saved`); await db.batch().set(au.ref, au.data).commit();
      return { id };
    }

    if (op === "issue") {
      const { ref, l } = await loadLease(db, a, d.id);
      if (["terminated", "renewed"].includes(l.status)) throw new HttpsError("failed-precondition", `A ${l.status} lease cannot be issued.`);
      const b64 = String(d.pdfBase64 ?? "").replace(/^data:[^,]+,/, "");
      if (!b64 || b64.length > 6_000_000) throw new HttpsError("invalid-argument", "PDF missing or too large.");
      const bytes = Buffer.from(b64, "base64");
      if (bytes.subarray(0, 4).toString() !== "%PDF") throw new HttpsError("invalid-argument", "Not a PDF.");
      const path = `leases/${a.rootId}/${l.id}.pdf`;
      await admin.storage().bucket().file(path).save(bytes, { contentType: "application/pdf", resumable: false });
      let code: string = l.shortCode ?? "";
      if (!code) for (let i = 0; i < 5 && !code; i++) {
        const c = newCode();
        try { await db.doc(`${LINKS}/${c}`).create({ code: c, kind: "lease", leaseId: l.id, rootId: a.rootId, path, clicks: 0, createdAt: nowIso() }); code = c; } catch (e: any) { if (e?.code !== 6) throw e; }
      }
      if (!code) throw new HttpsError("internal", "Could not allocate a link.");
      db.doc(`${LINKS}/${code}`).update({ filename: docFileName("Tenancy-Agreement", l.tenantName, l.unitNumber, `LSE-${String(l.id).slice(0, 6).toUpperCase()}`) }).catch(() => undefined);
      // Same tenant, same unit: links of earlier leases now serve this one (unless a newer lease is already issued).
      const others = (await col(db, LEASES).where("rootId", "==", a.rootId).where("tenantId", "==", l.tenantId).limit(100).get()).docs
        .map((s) => s.data()).filter((o) => o.id !== l.id && o.shortCode && o.shortCode !== code && o.propertyId === l.propertyId && o.unitNumber === l.unitNumber);
      if (!others.some((o) => String(o.createdAt) > String(l.createdAt))) {
        await db.doc(`${LINKS}/${code}`).set({ currentCode: null }, { merge: true });
        for (const o of others) await db.doc(`${LINKS}/${o.shortCode}`).set({ currentCode: code }, { merge: true });
      }
      const first_ = !l.issuedAt; const at = nowIso(); const days = daysUntil(l.endDate);
      const status = days < 0 ? "expired" : days <= REMINDER_DAYS[0] ? "expiring" : "active";
      await ref.update({ status, shortCode: code, pdfPath: path, pdfStale: false, issuedAt: l.issuedAt ?? at, reissuedAt: at, updatedAt: at });
      if (l.renewsLeaseId) await db.doc(`${LEASES}/${l.renewsLeaseId}`).update({ status: "renewed", renewedBy: l.id, updatedAt: at }).catch(() => undefined);
      const au = audit(db, a, l.officeId, "lease.issue", l.id, `Lease ${l.id} issued`); await db.batch().set(au.ref, au.data).commit();
      const link = `${LINK_BASE}/${code}`;
      // New copy = new signing round: forget the earlier signed file.
      await db.doc(`${LINKS}/${code}`).set({ signedPath: null, signedState: null }, { merge: true });
      await ref.update({ signing: {} });
      await registerSignDoc({ id: docId("lease", l.id), kind: "lease", refId: l.id, rootId: a.rootId, officeId: l.officeId, title: `the tenancy agreement for ${l.unitNumber}`, linkCode: code, path,
        parties: { tenant: { name: l.tenantName, phone: l.tenantPhone }, agency: { name: l.landlordName, phone: "" } } });
      await autoSign(docId("lease", l.id), a);
      const signUrl = await partyLink(docId("lease", l.id), "tenant");
      const both = signUrl ? `${link} . Sign it here: ${signUrl}` : link;
      const sms = first_
        ? `Hi ${first(l.tenantName)}, your lease for ${l.unitNumber} is ready. Download: ${both} . Pay rent, renew or request move-out: ${PAY_URL}`
        : `Hi ${first(l.tenantName)}, your lease for ${l.unitNumber} was updated. Download: ${both} . Manage it at ${PAY_URL}`;
      // notify:false refreshes an already-issued document silently; a first issue is always sent.
      const sent = d.notify === false && !first_ ? false : await smsTenant(db, { ...l, id: l.id }, sms);
      return { link, signLink: signUrl, smsSent: sent, status };
    }

    if (op === "list") {
      const snap = await col(db, LEASES).where("rootId", "==", a.rootId).limit(1000).get();
      const rows = snap.docs.map((s) => s.data()).filter((l) => a.role === "owner" || l.officeId === a.officeId);
      return { leases: rows.map(publicLease) };
    }
    if (op === "get") { const { l } = await loadLease(db, a, d.id); return { lease: publicLease(l) }; }

    if (op === "signSetup") {   // own signature for any signing role; the stamp only for the account owner
      const s = await staffSigner(db, a, req.auth!.token as Record<string, unknown>);
      return { url: await setupLink(orgKey("pms", a.rootId), s, a.role === "owner") };
    }
    if (op === "signLink") {    // the landlord / agency side of one lease
      const { l } = await loadLease(db, a, d.id);
      const url = await partyLink(docId("lease", l.id), "agency", await staffSigner(db, a, req.auth!.token as Record<string, unknown>));
      if (!url) throw new HttpsError("failed-precondition", "Issue the lease first, and make sure your profile has a Safaricom number.");
      return { url };
    }

    if (op === "extend") {
      const { ref, l } = await loadLease(db, a, d.id);
      const endDate = d.months ? addMonths(l.endDate, Math.min(60, Math.max(1, Number(d.months)))) : dateStr(d.endDate, "endDate");
      if (endDate <= l.startDate) throw new HttpsError("invalid-argument", "Bad end date.");
      await ref.update({ endDate, status: daysUntil(endDate) > REMINDER_DAYS[0] ? "active" : "expiring", remindersSent: [], pdfStale: true, updatedAt: nowIso() });
      return { endDate, pdfStale: true };
    }
    if (op === "renew") {   // new draft for the next term; the old lease becomes 'renewed' when the new one is issued
      const { l } = await loadLease(db, a, d.id);
      const months = Math.min(60, Math.max(1, Number(d.months) || 12)); const startDate = addDays(l.endDate, 1);
      const id = col(db, LEASES).doc().id, at = nowIso();
      const { shortCode, pdfPath, issuedAt, reissuedAt, pdfStale, remindersSent, expiredNotified, renewedBy, ...keep } = l; void [shortCode, pdfPath, issuedAt, reissuedAt, pdfStale, remindersSent, expiredNotified, renewedBy];
      await db.doc(`${LEASES}/${id}`).set({ ...keep, id, status: "draft", startDate, endDate: addDays(addMonths(startDate, months), -1), ...(d.rent != null ? { rent: money(d.rent) } : {}), renewsLeaseId: l.id, remindersSent: [], createdBy: actorRef(a), createdAt: at, updatedAt: at });
      return { id };
    }
    if (op === "terminate") {
      const { ref, l } = await loadLease(db, a, d.id); const at = nowIso();
      await ref.update({ status: "terminated", terminatedAt: at, updatedAt: at });
      const au = audit(db, a, l.officeId, "lease.terminate", l.id, `Lease ${l.id} terminated`); await db.batch().set(au.ref, au.data).commit();
      return { ok: true };
    }

    if (op === "requests") {
      const snap = await col(db, REQUESTS).where("rootId", "==", a.rootId).limit(500).get();
      return { requests: snap.docs.map((s) => s.data()).filter((r) => a.role === "owner" || r.officeId === a.officeId).sort((x, y) => String(y.createdAt).localeCompare(String(x.createdAt))) };
    }
    if (op === "decide") {   // renew / extend only; move-outs are decided in the existing Move-outs screen (pmsDecideMoveOut)
      requireRole(a, "owner", "office_admin", "manager");
      const rRef = db.doc(`${REQUESTS}/${str(d.requestId, "requestId", 60)}`); const r = (await rRef.get()).data();
      if (!r || r.rootId !== a.rootId) throw new HttpsError("not-found", "Request not found.");
      if (a.role !== "owner" && a.officeId !== r.officeId) throw forbidden();
      if (r.kind === "moveout") throw new HttpsError("failed-precondition", "Decide move-outs on the Move-outs screen.");
      if (r.status !== "pending") throw new HttpsError("failed-precondition", "already-decided");
      const approve = d.decision === "approved"; if (!approve && d.decision !== "rejected") throw new HttpsError("invalid-argument", "decision");
      const { ref, l } = await loadLease(db, a, r.leaseId); const at = nowIso(); const months = Math.min(60, Math.max(1, Number(d.months ?? r.months) || 12));
      let out: Record<string, unknown> = {};
      if (approve && r.kind === "extend") { const endDate = addMonths(l.endDate, months); await ref.update({ endDate, status: daysUntil(endDate) > REMINDER_DAYS[0] ? "active" : "expiring", remindersSent: [], pdfStale: true, updatedAt: at }); out = { endDate, pdfStale: true }; }
      if (approve && r.kind === "renew") { const startDate = addDays(l.endDate, 1); const id = col(db, LEASES).doc().id;
        const { shortCode, pdfPath, issuedAt, reissuedAt, pdfStale, remindersSent, expiredNotified, renewedBy, ...keep } = l; void [shortCode, pdfPath, issuedAt, reissuedAt, pdfStale, remindersSent, expiredNotified, renewedBy];
        await db.doc(`${LEASES}/${id}`).set({ ...keep, id, status: "draft", startDate, endDate: addDays(addMonths(startDate, months), -1), renewsLeaseId: l.id, remindersSent: [], createdBy: actorRef(a), createdAt: at, updatedAt: at }); out = { newLeaseId: id }; }
      await rRef.update({ status: approve ? "approved" : "rejected", decidedBy: actorRef(a), decidedAt: at, months });
      await smsTenant(db, l, approve
        ? `Hi ${first(l.tenantName)}, your lease ${r.kind} request for ${l.unitNumber} was approved. A new agreement will be sent to you. ${PAY_URL}`
        : `Hi ${first(l.tenantName)}, your lease ${r.kind} request for ${l.unitNumber} was not approved. Please contact your landlord/agent. ${PAY_URL}`);
      return { ok: true, ...out };
    }
    throw new HttpsError("invalid-argument", "Unknown op.");
  });

// ---- tenant API ----------------------------------------------------------------------------------------------------------
export const payLease = onCall({ region: REGION, memory: "256MiB", timeoutSeconds: 60, maxInstances: 10, cors: true, secrets: BUNDLE_SECRETS },
  async (req): Promise<Record<string, unknown>> => {
    if (!req.auth) throw new HttpsError("unauthenticated", "Sign in required.");
    const tok = req.auth.token as { phone_number?: unknown; otp_phone?: unknown };
    const phone = normalizeKePhone(String(tok.otp_phone || tok.phone_number || ""));
    if (!phone) throw new HttpsError("permission-denied", "Verified phone required.");
    const db = plotDb(); const d = (req.data ?? {}) as Record<string, any>; const op = String(d.op ?? "");
    const mine = async () => (await col(db, LEASES).where("tenantPhone", "==", phone).limit(50).get()).docs.map((s) => s.data()).filter((l) => l.shortCode && ["active", "expiring", "expired"].includes(l.status));

    if (op === "mine") {
      const leases = await mine();
      const reqs = (await col(db, REQUESTS).where("tenantPhone", "==", phone).limit(50).get()).docs.map((s) => s.data());
      return { leases: leases.map((l) => ({ id: l.id, unitNumber: l.unitNumber, propertyName: l.propertyName, startDate: l.startDate, endDate: l.endDate, rent: l.rent, status: l.status, daysLeft: daysUntil(l.endDate), link: `${LINK_BASE}/${l.shortCode}` })),
        requests: reqs.map((r) => ({ id: r.id, leaseId: r.leaseId, kind: r.kind, status: r.status, months: r.months ?? null, moveOutDate: r.moveOutDate ?? null, createdAt: r.createdAt })) };
    }
    if (op === "request") {
      const kind = String(d.kind); if (!["renew", "extend", "moveout"].includes(kind)) throw new HttpsError("invalid-argument", "kind");
      const l = (await mine()).find((x) => x.id === d.leaseId); if (!l) throw new HttpsError("not-found", "Lease not found.");
      if (l.status === "expired" && kind !== "renew") throw new HttpsError("failed-precondition", "This lease has expired; ask to renew.");
      const open = await col(db, REQUESTS).where("leaseId", "==", l.id).where("status", "==", "pending").limit(5).get();
      if (open.docs.some((s) => s.data().kind === kind)) throw new HttpsError("already-exists", "You already have this request pending.");
      const at = nowIso(); const id = col(db, REQUESTS).doc().id; const note = String(d.note ?? "").slice(0, 300);
      const months = kind === "moveout" ? undefined : Math.min(24, Math.max(1, Number(d.months) || 12));
      const rec: Record<string, any> = { id, rootId: l.rootId, officeId: l.officeId, leaseId: l.id, tenantId: l.tenantId, tenantName: l.tenantName, tenantPhone: phone, unitNumber: l.unitNumber, kind, status: "pending", note, createdAt: at, ...(months ? { months } : {}) };
      if (kind === "moveout") {   // reuse the existing Move-outs screen: same document shape pmsDecideMoveOut already decides
        const moveOutDate = dateStr(d.moveOutDate, "moveOutDate"); if (moveOutDate < todayNairobi()) throw new HttpsError("invalid-argument", "Move-out date is in the past.");
        const mid = db.collection(`users/${l.rootId}/moveOutRequests`).doc().id;
        await db.doc(`users/${l.rootId}/moveOutRequests/${mid}`).set({ id: mid, tenantId: Number(l.tenantId) || l.tenantId, propertyId: Number(l.propertyId) || l.propertyId, officeId: l.officeId, requestedBy: { uid: `tenant:${phone}`, role: "agent", officeId: l.officeId }, requestedAt: at, moveOutDate, reason: note || "Requested by tenant in PAY", status: "pending", source: "tenant", leaseId: l.id, tenantPhone: phone });
        rec.moveOutRequestId = mid; rec.moveOutDate = moveOutDate;
      }
      await db.doc(`${REQUESTS}/${id}`).set(rec);
      const what = kind === "moveout" ? `move-out on ${rec.moveOutDate}` : `${kind} (${months} mo)`;
      await notifyOwner(db, l, `leasereq:${id}`, "Lease request", `${l.tenantName} (${l.unitNumber}) requested ${what}.`);
      await smsStaff(db, l, `Lease request: ${l.tenantName}, ${l.unitNumber} wants to ${what}. Open PMS to decide.`);
      await smsTenant(db, l, `Hi ${first(l.tenantName)}, your ${kind === "moveout" ? "move-out" : kind} request for ${l.unitNumber} was sent. We will SMS you once it is decided.`);
      return { id };
    }
    throw new HttpsError("invalid-argument", "Unknown op.");
  });

// ---- public PDF link: https://pay.samuhia.co.ke/l/<code> -------------------------------------------------------------------
export const leaseLink = onRequest({ region: "us-central1", memory: "256MiB", maxInstances: 10, timeoutSeconds: 60 }, async (req, res) => {
  const m = /^\/(?:l\/)?([a-z0-9]{5,12})\/?$/.exec(req.path || ""); if (!m) { res.status(404).send("Not found"); return; }
  const db = plotDb(); const ref = db.doc(`${LINKS}/${m[1]}`); let s = (await ref.get()).data();
  if (!s) { res.status(404).send("Link not found"); return; }
  // An old lease link serves the newest lease: follow supersede pointers and (for older data) renewals.
  const seen = new Set([m[1]]);
  while (s.kind === "lease" && seen.size < 10) {
    let next: string = typeof s.currentCode === "string" ? s.currentCode : "";
    if (!next && s.leaseId) {
      const renewedBy = (await db.doc(`${LEASES}/${s.leaseId}`).get()).data()?.renewedBy;
      if (renewedBy) next = String((await db.doc(`${LEASES}/${renewedBy}`).get()).data()?.shortCode ?? "");
    }
    if (!next || seen.has(next)) break;
    const n: admin.firestore.DocumentData | undefined = (await db.doc(`${LINKS}/${next}`).get()).data();
    if (!n || n.rootId !== s.rootId) break;
    seen.add(next); s = n;
  }
  // Signed copy by default once anyone has signed; ?v=original is always the unsigned one.
  const signed = typeof s.signedPath === "string" && req.query.v !== "original";
  const file = admin.storage().bucket().file(String(signed ? s.signedPath : s.path));
  if (!(await file.exists())[0]) { res.status(404).send("Document not available"); return; }
  ref.update({ clicks: admin.firestore.FieldValue.increment(1) }).catch(() => undefined);
  const tag = (n: string) => n.replace(/\.pdf$/i, `-${signed ? s.signedState : "UNSIGNED"}.pdf`);
  res.set({ "Content-Type": "application/pdf", "Content-Disposition": `${req.query.dl === "0" ? "inline" : "attachment"}; ${dispositionName(tag(typeof s.filename === "string" && s.filename ? s.filename : s.kind === "landlordAgreement" ? `Landlord-Management-Agreement-${m[1]}.pdf` : `Tenancy-Agreement-${m[1]}.pdf`))}`, "Cache-Control": "private, no-store" });
  file.createReadStream().on("error", () => { if (!res.headersSent) res.status(500).end(); }).pipe(res);
});

// ---- daily job -----------------------------------------------------------------------------------------------------------
export async function runLeaseReminders(db: admin.firestore.Firestore, nowMs = Date.now(), deadlineMs = Infinity): Promise<{ checked: number; reminded: number; expired: number }> {
  const today = todayNairobi(nowMs); let checked = 0, reminded = 0, expired = 0; let last: admin.firestore.QueryDocumentSnapshot | undefined;
  for (;;) {
    let q = col(db, LEASES).where("status", "in", ["active", "expiring"]).orderBy(admin.firestore.FieldPath.documentId()).limit(300);
    if (last) q = q.startAfter(last);
    const snap = await q.get(); if (snap.empty) break; last = snap.docs[snap.docs.length - 1];
    for (const s of snap.docs) {
      if (Date.now() > deadlineMs) return { checked, reminded, expired };
      const l = s.data(); checked++;
      try {
        const days = daysUntil(l.endDate, today);
        if (days < 0) {
          await s.ref.update({ status: "expired", expiredNotified: true, updatedAt: nowIso() }); expired++;
          if (!l.expiredNotified) {
            await smsTenant(db, l, `Hi ${first(l.tenantName)}, your lease for ${l.unitNumber} ended on ${l.endDate}. To renew, open ${PAY_URL}`);
            await smsStaff(db, l, `Lease expired: ${l.tenantName}, ${l.unitNumber} (ended ${l.endDate}). Renew or terminate in PMS > Leases.`);
            await notifyOwner(db, l, `leaseexp:${l.id}`, "Lease expired", `${l.tenantName} (${l.unitNumber}) lease ended ${l.endDate}.`);
          }
          continue;
        }
        const { send, sentAll } = dueReminder(days, Array.isArray(l.remindersSent) ? l.remindersSent : []);
        if (send == null) continue;
        await s.ref.update({ status: "expiring", remindersSent: sentAll, updatedAt: nowIso() });   // marked first: a retry never double-sends
        await smsTenant(db, l, `Hi ${first(l.tenantName)}, your lease for ${l.unitNumber} ends on ${l.endDate} (${days} days). Renew or extend: ${PAY_URL}`);
        await smsStaff(db, l, `Lease ending in ${days} days: ${l.tenantName}, ${l.unitNumber} (${l.endDate}). Renew in PMS > Leases.`);
        await notifyOwner(db, l, `leaserem:${l.id}:${send}`, `Lease ends in ${days} days`, `${l.tenantName} (${l.unitNumber}) lease ends ${l.endDate}.`);
        reminded++;
      } catch (e) { console.error("lease reminder", s.id, (e as Error).message); }
    }
  }
  return { checked, reminded, expired };
}
export const jobLeaseReminders = onTaskDispatched({ ...JOB_QUEUE, timeoutSeconds: 540, memory: "512MiB", secrets: BUNDLE_SECRETS },
  async () => { console.log("jobLeaseReminders", await runLeaseReminders(plotDb(), Date.now(), Date.now() + 480_000)); });
