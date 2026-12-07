// Credit ledger on Firestore. Everything here is server-only (rules deny clients). The ledger is a DERIVED copy of what landlords
// sync into users/{uid}/invoices: one obligation doc per invoice, with no names, phones or landlord identity beyond an opaque
// source key. A profile is recomputed on every invoice or payment write, so the score moves with every transaction.
import * as admin from "firebase-admin";
import * as crypto from "crypto";
import { computeIdKey, computePhoneKey, MYCHAMA_ID_PEPPER, normalizeIdNumber, normalizeKePhone } from "../mychama/config";
import { toMillis } from "../compliance/freshness";
import { KE_MOBILE } from "../landlordWatch/constants";
import { computeCredit, dataHealth, MODEL_VERSION, type CreditResult, type Obligation, type Pay } from "./engine";
import { ID_MAX, ID_MIN } from "./constants";

type Db = admin.firestore.Firestore;
const num = (v: unknown): number => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.min(n, 1e10) : 0; };

export interface ObligationDoc { uid: string; src: string; m: string; dueAt: number; billed: number; pays: Pay[]; upd: number }
export interface Contact { name: string; phone: string; phoneKey: string }
export interface ProfileDoc {
  subjectKey: string; idLast: string; months: number; lastActivityAt: number | null; lastSyncAt: number | null; hasOpenOverdue: boolean;
  score: number | null; grade: string | null; sources: number; srcUids: string[]; contact?: Contact; updatedAt: number; model: string;
}

/** Subject key = keyed hash of the normalised ID. The raw ID is never stored in the ledger. */
export function subjectKeyOf(rawId: unknown): { id: string; key: string } | null {
  const id = normalizeIdNumber(String(rawId ?? ""));
  if (id.length < ID_MIN || id.length > ID_MAX) return null;
  return { id, key: computeIdKey(id) };
}
export const srcKeyOf = (uid: string): string => crypto.createHmac("sha256", MYCHAMA_ID_PEPPER.value()).update(`credit-src:${uid}`).digest("hex").slice(0, 12);

/** Payments from the invoice's payments sub-collection, reconciled to the invoice's own amountPaid (the source of truth). */
export function paysFor(inv: Record<string, any>, rows: Array<Record<string, any>>, nowMs: number): Pay[] {
  let pays: Pay[] = rows.filter((p) => p.deleted !== true && p.reversed !== true).map((p) => ({ at: toMillis(p.paymentDate) ?? toMillis(p.createdAt) ?? 0, amount: num(p.amount) })).filter((p) => p.at > 0 && p.amount > 0);
  const total = num(inv.amountPaid);
  pays.sort((a, b) => a.at - b.at);
  let have = pays.reduce((s, p) => s + p.amount, 0);
  while (pays.length && have > total + 1) { have -= pays[pays.length - 1].amount; pays = pays.slice(0, -1); }   // a reversal: drop the newest first
  if (total > have + 1) pays.push({ at: toMillis(inv.paidDate) ?? toMillis(inv.lastModified) ?? nowMs, amount: Math.round((total - have) * 100) / 100 });
  return pays.slice(-60);
}

/**
 * Whose record an invoice belongs to. A person with several units has one tenant row per unit; the first row id is their national ID
 * and later rows carry it as `holderId` (PMS multi-unit tenants). So the person is holderId when present, else the row id.
 */
export const personOf = (tenant: Record<string, any> | undefined, tenantId: unknown): string => String(tenant?.holderId || tenantId || "");

/** What one landlord invoice contributes, or null when it must not be in the ledger (deleted, restricted, no ID, no due date). */
export function toObligation(uid: string, invId: string, inv: Record<string, any>, pays: Pay[], subjectId?: unknown): { subject: { id: string; key: string }; doc: ObligationDoc } | null {
  if (!inv || inv.deleted === true) return null;
  const subject = subjectKeyOf(subjectId || inv.tenantId);
  const dueAt = toMillis(inv.dueDate), billed = num(inv.totalAmount);
  if (!subject || !dueAt || !billed) return null;
  return { subject, doc: { uid, src: srcKeyOf(uid), m: String(inv.billingMonth || "").slice(0, 7), dueAt, billed, pays, upd: Date.now() } };
}

const docId = (src: string, invId: string) => `${src}_${invId}`.replace(/[\/\s]/g, "_").slice(0, 120);
const obligations = (db: Db, key: string) => db.collection("creditLedger").doc(key).collection("obligations");

/** Reads one invoice (+ payments), applies the landlord's restrictions, and writes or removes its obligation. Returns the subjects touched. */
export async function syncInvoice(db: Db, uid: string, invId: string, before: Record<string, any> | undefined, after: Record<string, any> | undefined, nowMs = Date.now()): Promise<{ keys: string[]; contact?: { key: string; contact: Contact } }> {
  const keys = new Set<string>();
  const src = srcKeyOf(uid), ref = (k: string) => obligations(db, k).doc(docId(src, invId));
  let prev: ReturnType<typeof subjectKeyOf> = null;
  if (before) prev = subjectKeyOf(personOf((await db.doc(`users/${uid}/tenants/${String(before.tenantId ?? "")}`).get()).data(), before.tenantId));
  let write: ReturnType<typeof toObligation> = null, contact: { key: string; contact: Contact } | undefined;
  if (after && after.deleted !== true) {
    const tid = String(after.tenantId ?? "");
    const [tSnap, pSnap] = await Promise.all([db.doc(`users/${uid}/tenants/${tid}`).get(), after.propertyId != null ? db.doc(`users/${uid}/properties/${after.propertyId}`).get() : Promise.resolve(null)]);
    const t = tSnap.data(), restricted = (tSnap.exists && (t?.isRestricted === true || t?.deleted === true)) || (pSnap?.exists && pSnap.data()?.isRestricted === true);
    if (!restricted) {
      const payRows = num(after.amountPaid) > 0 ? (await db.collection(`users/${uid}/invoices/${invId}/payments`).get()).docs.map((d) => d.data()) : [];
      write = toObligation(uid, invId, after, paysFor(after, payRows, nowMs), personOf(t, tid));
      const phone = normalizeKePhone(String(t?.phone ?? ""));
      if (write && t?.name && KE_MOBILE.test(phone)) contact = { key: write.subject.key, contact: { name: String(t.name).slice(0, 80), phone, phoneKey: computePhoneKey(phone) } };
    }
  }
  if (prev && (!write || prev.key !== write.subject.key)) { await ref(prev.key).delete().catch(() => undefined); keys.add(prev.key); }   // the invoice moved to another tenant, or went away
  if (write) {
    // An invoice change and its payment change both fire a trigger: the second finds the obligation already current and stops here,
    // so the profile is re-derived once per real change, not twice.
    const cur = (await ref(write.subject.key).get()).data() as ObligationDoc | undefined;
    const d = write.doc;
    const same = !!cur && cur.uid === d.uid && cur.m === d.m && cur.dueAt === d.dueAt && cur.billed === d.billed && JSON.stringify(cur.pays ?? []) === JSON.stringify(d.pays);
    if (!same) { await ref(write.subject.key).set(d); keys.add(write.subject.key); }
  }
  return { keys: [...keys], contact };
}

export async function loadObligations(db: Db, key: string): Promise<{ list: Obligation[]; docs: ObligationDoc[] }> {
  const snap = await obligations(db, key).limit(600).get();
  const docs = snap.docs.map((d) => d.data() as ObligationDoc);
  return { docs, list: snap.docs.map((d, i) => ({ id: d.id, month: docs[i].m, dueAt: docs[i].dueAt, billed: docs[i].billed, pays: docs[i].pays ?? [], verified: true })) };
}

export async function latestSync(db: Db, uids: string[]): Promise<number | null> {
  const t = await Promise.all(uids.map(async (u) => toMillis((await db.doc(`users/${u}`).get()).data()?.lastSyncTime)));
  const known = t.filter((x): x is number => x !== null);
  return known.length ? Math.max(...known) : null;
}

export function activityOf(docs: ObligationDoc[], nowMs: number): number | null {
  const ts: number[] = [];
  for (const d of docs) { if (d.dueAt <= nowMs) ts.push(d.dueAt); if (d.upd) ts.push(d.upd); for (const p of d.pays ?? []) if (p.at <= nowMs) ts.push(p.at); }
  return ts.length ? Math.max(...ts) : null;
}

/** Recompute and store the profile. Called after every invoice/payment write and by the daily ageing job. */
export async function refreshProfile(db: Db, key: string, extra: { contact?: Contact; idLast?: string } = {}, nowMs = Date.now()): Promise<{ result: CreditResult; profile: ProfileDoc } | null> {
  const { list, docs } = await loadObligations(db, key);
  const ref = db.collection("creditProfiles").doc(key);
  if (list.length === 0) { await ref.delete().catch(() => undefined); return null; }
  const result = computeCredit(list, nowMs);
  const uids = [...new Set(docs.map((d) => d.uid))];
  const old = (await ref.get()).data() as ProfileDoc | undefined;
  const profile: ProfileDoc = {
    subjectKey: key, idLast: extra.idLast ?? old?.idLast ?? "", months: result.months, lastActivityAt: activityOf(docs, nowMs), lastSyncAt: await latestSync(db, uids),
    hasOpenOverdue: result.metrics.openCount > 0, score: result.score, grade: result.grade, sources: new Set(docs.map((d) => d.src)).size, srcUids: uids.slice(0, 20), updatedAt: nowMs, model: MODEL_VERSION,
    ...((extra.contact ?? old?.contact) ? { contact: (extra.contact ?? old?.contact)! } : {}),
  };
  await ref.set(profile);
  return { result, profile };
}

/** Health as at now. The landlord's sync time is read live (the stored one is only as new as the last transaction). */
export async function liveHealth(db: Db, p: ProfileDoc, nowMs: number) {
  const lastSyncAt = p.srcUids?.length ? await latestSync(db, p.srcUids) : p.lastSyncAt;
  return dataHealth({ months: p.months, lastActivityAt: p.lastActivityAt, lastSyncAt }, nowMs);
}
