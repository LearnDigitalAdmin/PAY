// Contract section 7 — leased id blocks from users/{rootId}/idCounters/{kind}.
import * as admin from "firebase-admin";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { REGION, plotDb } from "../mychama/config";
import { canLease, requireRole, resolveActor } from "./authz";
import { writeAudit } from "./audit";
import { actorRef } from "./authz";

export type IdKind = "property" | "unit" | "tenant" | "invoice";
/** Contract 7: on accounts with offices an invoice number is INV-{office.code}-{yyyymm}-{seq}, seq from the invoice lease. */
export const invoiceNumber = (officeCode: string | null | undefined, billingMonth: string, seq: number): string =>
  officeCode ? `INV-${officeCode}-${billingMonth.replace("-", "")}-${seq}` : `INV-${billingMonth.replace("-", "")}-${seq}`;
/** Kinds a device may lease. "tenant" is deliberately absent (see pmsLeaseIds); initCounters skips it too. */
export const KINDS: IdKind[] = ["property", "unit", "invoice"];
export const BLOCK_SIZE: Record<IdKind, number> = { property: 20, unit: 100, tenant: 100, invoice: 200 };
/** Where the legacy per-device ranges began (Database.tsx); a counter is never initialised below these. */
export const RANGE_START: Record<IdKind, number> = { property: 111, unit: 111001, tenant: 11111, invoice: 1111111 };
const COLLECTION: Record<IdKind, string> = { property: "properties", unit: "units", tenant: "tenants", invoice: "invoices" };
const MAX_BLOCK = 500;

/** Inside a caller's transaction (used by the delegate so a created record and its id commit together). */
export async function reserveIds(t: admin.firestore.Transaction, db: admin.firestore.Firestore, rootId: string, kind: IdKind, count: number, floor?: number): Promise<{ from: number; to: number; write: () => void }> {
  const ref = db.doc(`users/${rootId}/idCounters/${kind}`);
  const snap = await t.get(ref);
  const next = Number.isSafeInteger(snap.data()?.next) ? (snap.data()!.next as number) : RANGE_START[kind];
  const from = Math.max(next, RANGE_START[kind], Number.isSafeInteger(floor) ? (floor as number) : 0);
  const to = from + count - 1;
  return { from, to, write: () => t.set(ref, { next: to + 1 }, { merge: true }) };
}

export async function leaseIds(db: admin.firestore.Firestore, rootId: string, kind: IdKind, count: number | undefined, holderUid: string, deviceId?: string, floor?: number): Promise<{ from: number; to: number }> {
  const size = Math.min(Math.max(Math.floor(count ?? BLOCK_SIZE[kind]), 1), MAX_BLOCK);
  const leaseRef = db.collection(`users/${rootId}/idLeases`).doc();
  // Accounts that never ran initCounters (every single-user account): seed the counter above the highest id already in the
  // cloud (soft-deleted docs included) so a first block can never overlap existing records.
  if (!(await db.doc(`users/${rootId}/idCounters/${kind}`).get()).exists) await raiseCounter(db, rootId, kind);
  return db.runTransaction(async (t) => {
    const r = await reserveIds(t, db, rootId, kind, size, floor);
    r.write();
    t.set(leaseRef, { kind, from: r.from, to: r.to, holderUid, deviceId: deviceId ?? null, at: new Date().toISOString() });
    return { from: r.from, to: r.to };
  }, { maxAttempts: 25 });   // one counter doc is a hot spot when many devices reconnect together: retry well past the SDK default of 5
}

export const pmsLeaseIds = onCall({ region: REGION, memory: "256MiB", timeoutSeconds: 30, maxInstances: 20, cors: true },
  async (req): Promise<{ from: number; to: number }> => {
    const db = plotDb();
    const a = await resolveActor(db, req.auth);
    const kind = (req.data as { kind?: string } | undefined)?.kind as IdKind;
    // Tenant ids are the national ID the user types, never leased. Old clients asking get a clear, final answer.
    if ((kind as string) === "tenant") throw new HttpsError("failed-precondition", "tenant-ids-not-leased");
    if (!KINDS.includes(kind)) throw new HttpsError("invalid-argument", "kind must be property, unit or invoice");
    if (!canLease(a, kind)) throw new HttpsError("permission-denied", "forbidden-role");
    const count = (req.data as { count?: unknown }).count;
    const deviceId = typeof (req.data as any)?.deviceId === "string" ? (req.data as any).deviceId : undefined;
    // floor: the device's highest id not yet in the cloud (offline-created legacy rows), so a first block never overlaps them. Capped to sane ranges.
    const rawFloor = Number((req.data as any)?.floor); const cap = kind === "property" ? 11_109 : kind === "invoice" ? 999_999_999 : 0;
    const floor = cap && Number.isSafeInteger(rawFloor) && rawFloor > 0 && rawFloor <= cap ? rawFloor + 1 : undefined;
    return leaseIds(db, a.rootId, kind, typeof count === "number" ? count : undefined, a.uid, deviceId, floor);
  });

/** Highest numeric document id of a kind under users/{rootId} (units live under each property: users/{root}/properties/{p}/units). */
async function maxIdIn(col: admin.firestore.CollectionReference): Promise<number> {
  let max = 0; let last: admin.firestore.QueryDocumentSnapshot | undefined;
  for (;;) {
    let q = col.select().orderBy(admin.firestore.FieldPath.documentId()).limit(1000);
    if (last) q = q.startAfter(last);
    const s = await q.get();
    for (const d of s.docs) { const n = Number(d.id); if (Number.isSafeInteger(n) && n > max) max = n; }
    if (s.size < 1000) return max;
    last = s.docs[s.size - 1];
  }
}
async function maxCloudId(db: admin.firestore.Firestore, rootId: string, kind: IdKind): Promise<number> {
  if (kind !== "unit") return maxIdIn(db.collection(`users/${rootId}/${COLLECTION[kind]}`));
  let max = 0;
  for (const p of await db.collection(`users/${rootId}/properties`).listDocuments()) max = Math.max(max, await maxIdIn(p.collection("units")));
  return max;
}

/** Idempotent: a counter is only ever raised, never lowered, so re-running (or running after devices leased) is safe. */
async function raiseCounter(db: admin.firestore.Firestore, rootId: string, kind: IdKind): Promise<number> {
  const wanted = Math.max((await maxCloudId(db, rootId, kind)) + 1, RANGE_START[kind]);
  const ref = db.doc(`users/${rootId}/idCounters/${kind}`);
  return db.runTransaction(async (t) => {
    const cur = (await t.get(ref)).data()?.next;
    const next = Number.isSafeInteger(cur) ? Math.max(cur as number, wanted) : wanted;
    if (next !== cur) t.set(ref, { next }, { merge: true });
    return next;
  });
}
export async function initCounters(db: admin.firestore.Firestore, rootId: string): Promise<Record<IdKind, number>> {
  const out = {} as Record<IdKind, number>;
  for (const kind of KINDS) out[kind] = await raiseCounter(db, rootId, kind);
  return out;
}

export const pmsInitCounters = onCall({ region: REGION, memory: "512MiB", timeoutSeconds: 300, maxInstances: 5, cors: true },
  async (req): Promise<{ ok: true }> => {
    const db = plotDb();
    const a = await resolveActor(db, req.auth);
    requireRole(a, "owner");
    const counters = await initCounters(db, a.rootId);
    await writeAudit(db, a.rootId, actorRef(a), "counters.init", { kind: "idCounters", id: a.rootId }, "ID counters initialised", { after: counters });
    return { ok: true };
  });
