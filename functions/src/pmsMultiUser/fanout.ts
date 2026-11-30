// Section 6 fan-outs: pmsAssignProperties and pmsMoveProperty.
// Resumable (cursor in users/{rootId}/fanouts/{id}), idempotent (every write sets absolute target values), 400-doc batches.
// Calling again with the same arguments resumes a still-running fan-out instead of starting a second one.
import * as admin from "firebase-admin";
import { createHash } from "crypto";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { REGION, plotDb } from "../mychama/config";
import { type Actor, actorRef, resolveActor, forbidden } from "./authz";
import { writeAudit } from "./audit";
import { nowIso } from "./notify";
import { HO_OFFICE_ID, type PmsMember } from "./types";
import { findMemberDoc } from "./claims";

const BATCH = 400;
export const FANOUT_BUDGET_MS = 420_000;
type Step = "property" | "units" | "tenants" | "invoices" | "transcripts" | "businessExpenses" | "externalIncomes" | "done";
const STEPS: Step[] = ["property", "units", "tenants", "invoices", "transcripts", "businessExpenses", "externalIncomes"];

export interface FanoutItem { p: number; a?: 0 | 1; to?: string }   // assign: a=1 add / 0 remove; move: to=office
export interface FanoutDoc {
  id: string; hash: string; kind: "assign" | "move"; memberUid?: string; items: FanoutItem[];
  status: "running" | "done" | "failed"; i: number; step: Step; after: string | null; processed: number;
  total: number; startedAt: string; updatedAt: string; actor: { uid: string; role: string; officeId: string }; error?: string;
}

const fanRef = (db: admin.firestore.Firestore, rootId: string, id: string) => db.doc(`users/${rootId}/fanouts/${id}`);
const pad = (n: number) => n; void pad;

async function memberOf(db: admin.firestore.Firestore, rootId: string, uid: string, allowRemoved = false): Promise<PmsMember> {
  const f = await findMemberDoc(db, uid);
  if (!f || f.member.rootId !== rootId || (f.member.status === "removed" && !allowRemoved)) throw new HttpsError("not-found", "Member not found.");
  return f.member;
}

/** Who may assign whom (section 4). */
function assertCanAssign(a: Actor, m: PmsMember, property: { officeId?: string }, removing = false): void {
  const po = property.officeId || HO_OFFICE_ID;
  if (m.role !== "agent" && m.role !== "caretaker") throw new HttpsError("invalid-argument", "Only agents and caretakers are assigned to properties.");
  if (removing) {   // taking an assignment away only needs authority over the member, whichever office the property is in now
    if (!(a.role === "owner" || (a.role === "manager" && m.role === "caretaker") || (a.role === "office_admin" && m.role === "agent" && m.officeId === a.officeId))) throw forbidden();
    return;
  }
  if (m.role === "agent" && m.officeId !== po) throw new HttpsError("failed-precondition", "office-mismatch", { memberOffice: m.officeId, propertyOffice: po });
  const ok = a.role === "owner" || (a.role === "manager" && m.role === "caretaker") || (a.role === "office_admin" && m.role === "agent" && m.officeId === a.officeId && po === a.officeId);
  if (!ok) throw forbidden();
}

async function createOrResume(db: admin.firestore.Firestore, a: Actor, hashSrc: string, make: () => Omit<FanoutDoc, "id" | "hash" | "status" | "i" | "step" | "after" | "processed" | "startedAt" | "updatedAt" | "actor" | "total">): Promise<FanoutDoc> {
  const hash = createHash("sha256").update(`${a.rootId}|${hashSrc}`).digest("hex").slice(0, 20);
  const running = await db.collection(`users/${a.rootId}/fanouts`).where("hash", "==", hash).where("status", "==", "running").limit(1).get();
  if (!running.empty) return running.docs[0].data() as FanoutDoc;
  const base = make();
  const id = `${base.kind}_${hash}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const doc: FanoutDoc = { ...base, id, hash, status: "running", i: 0, step: "property", after: null, processed: 0, total: base.items.length, startedAt: nowIso(), updatedAt: nowIso(), actor: { uid: a.uid, role: a.role, officeId: a.officeId } };
  await fanRef(db, a.rootId, id).create(doc);
  await db.doc(`pmsFanoutQueue/${a.rootId}__${id}`).set({ rootId: a.rootId, id, status: "running", updatedAt: doc.updatedAt });
  return doc;
}

/** Page through `q` (equality-filtered, ordered by __name__) applying `patch` per doc, `BATCH` at a time. Returns false when the time budget ran out. */
async function sweep(db: admin.firestore.Firestore, f: FanoutDoc, rootId: string, mk: () => admin.firestore.Query, patch: (d: admin.firestore.QueryDocumentSnapshot) => Record<string, unknown> | null, after: string | null, onPage: (last: string | null) => Promise<void>, deadline: number, nested?: (d: admin.firestore.QueryDocumentSnapshot) => admin.firestore.Query): Promise<boolean> {
  let cursor = after;
  for (;;) {
    if (Date.now() > deadline) return false;
    let q = mk().orderBy(admin.firestore.FieldPath.documentId()).limit(BATCH);
    if (cursor) q = q.startAfter(cursor);
    const s = await q.get();
    if (s.empty) return true;
    let b = db.batch(); let n = 0;
    const flush = async () => { if (n) { await b.commit(); b = db.batch(); n = 0; } };
    for (const d of s.docs) {
      const p = patch(d); if (p) { b.update(d.ref, p); if (++n >= BATCH) await flush(); }
      if (nested) for (const c of (await nested(d).get()).docs) { const cp = patch(c); if (cp) { b.update(c.ref, cp); if (++n >= BATCH) await flush(); } }
    }
    await flush();
    cursor = s.docs[s.size - 1].id;
    await onPage(cursor);
    if (s.size < BATCH) return true;
  }
}

export async function runFanout(db: admin.firestore.Firestore, rootId: string, id: string, budgetMs = FANOUT_BUDGET_MS): Promise<FanoutDoc> {
  const ref = fanRef(db, rootId, id);
  const deadline = Date.now() + budgetMs;
  let f = (await ref.get()).data() as FanoutDoc | undefined;
  if (!f) throw new HttpsError("not-found", "fanout not found");
  const save = async (patch: Partial<FanoutDoc>) => {
    f = { ...f!, ...patch, updatedAt: nowIso() };
    await ref.set(f);
    const q = db.doc(`pmsFanoutQueue/${rootId}__${id}`);   // top-level registry so the resume job needs no collection-group index
    if (f.status === "done") await q.delete(); else await q.set({ rootId, id, status: f.status, updatedAt: f.updatedAt });
  };
  try {
    while (f.status === "running" && f.i < f.items.length) {
      const item = f.items[f.i];
      const propRef = db.doc(`users/${rootId}/properties/${item.p}`);
      const prop = await propRef.get();
      if (!prop.exists) { await save({ i: f.i + 1, step: "property", after: null, processed: f.processed + 1 }); continue; }
      let target: { officeId: string; assigned: string[] };
      if (f.step === "property") {
        const cur = prop.data() ?? {};
        const curOffice = typeof cur.officeId === "string" && cur.officeId ? cur.officeId : HO_OFFICE_ID;
        let assigned: string[] = Array.isArray(cur.assignedAgentUids) ? cur.assignedAgentUids.map(String) : [];
        let officeId = curOffice;
        if (f.kind === "assign") assigned = item.a === 0 ? assigned.filter((u) => u !== f!.memberUid) : [...new Set([...assigned, f.memberUid!])];
        else {
          officeId = item.to!;
          // agents of the old office must not keep access to a property that left it
          const keep: string[] = [];
          for (const u of assigned) { const m = (await findMemberDoc(db, u))?.member; if (m && m.status !== "removed" && (m.role === "caretaker" || m.officeId === officeId)) keep.push(u); }
          assigned = keep;
        }
        await propRef.update({ officeId, assignedAgentUids: assigned, updatedAt: nowIso(), lastModified: nowIso() });
        await save({ step: "units", after: null });
        target = { officeId, assigned };
      } else {
        const cur = prop.data() ?? {};
        target = { officeId: String(cur.officeId || HO_OFFICE_ID), assigned: Array.isArray(cur.assignedAgentUids) ? cur.assignedAgentUids.map(String) : [] };
      }
      const patch = (d: admin.firestore.QueryDocumentSnapshot) => {
        const x = d.data();
        if (x.officeId === target.officeId && JSON.stringify(x.assignedAgentUids ?? []) === JSON.stringify(target.assigned)) return null;   // already there: idempotent skip
        return { officeId: target.officeId, assignedAgentUids: target.assigned, updatedAt: nowIso(), lastModified: nowIso() };
      };
      const eq = (c: string) => () => db.collection(`users/${rootId}/${c}`).where("propertyId", "==", item.p) as admin.firestore.Query;
      const steps: Array<[Step, () => admin.firestore.Query, ((d: admin.firestore.QueryDocumentSnapshot) => admin.firestore.Query) | undefined]> = [
        ["units", () => db.collection(`users/${rootId}/properties/${item.p}/units`), undefined],
        ["tenants", eq("tenants"), undefined],
        ["invoices", eq("invoices"), (d) => d.ref.collection("payments")],   // payments ride along with their invoice
        ["transcripts", eq("transcripts"), undefined],
        ["businessExpenses", eq("businessExpenses"), undefined],
        ["externalIncomes", eq("externalIncomes"), undefined],
      ];
      let finished = true;
      for (const [name, mk, nested] of steps) {
        if (STEPS.indexOf(name) < STEPS.indexOf(f.step)) continue;
        const startAfter = name === f.step ? f.after : null;
        const ok = await sweep(db, f, rootId, mk, patch, startAfter, async (last) => { await save({ step: name, after: last, processed: f!.processed + 0 }); }, deadline, nested);
        if (!ok) { finished = false; break; }
        const next = STEPS[STEPS.indexOf(name) + 1] ?? "done";
        await save({ step: next, after: null });
      }
      if (!finished) return f;   // out of time: status stays 'running', the next call (or the hourly job) resumes at this cursor
      await save({ i: f.i + 1, step: "property", after: null, processed: f.processed + 1 });
    }
    if (f.status === "running") await save({ status: "done", step: "done", after: null });
  } catch (e: any) {
    console.error(`fanout ${id} failed:`, e?.message || e);
    await save({ status: "running", error: String(e?.message || e).slice(0, 300) });   // stays resumable
    throw new HttpsError("internal", "fanout-interrupted", { fanoutId: id });
  }
  return f!;
}

export async function startAssign(db: admin.firestore.Firestore, a: Actor, memberUid: string, propertyIds: number[], mode: "set" | "add" | "remove", allowRemoved = false): Promise<string> {
  if (!["set", "add", "remove"].includes(mode)) throw new HttpsError("invalid-argument", "mode must be set, add or remove");
  const ids = [...new Set((propertyIds ?? []).map(Number))].filter((n) => Number.isSafeInteger(n));
  if (ids.length > 2000) throw new HttpsError("invalid-argument", "At most 2000 properties per call.");
  const m = await memberOf(db, a.rootId, memberUid, allowRemoved);
  const items: FanoutItem[] = [];
  const wanted = new Set(ids);
  for (const p of ids) {
    const snap = await db.doc(`users/${a.rootId}/properties/${p}`).get();
    if (!snap.exists) throw new HttpsError("not-found", `Property ${p} not found.`);
    assertCanAssign(a, m, snap.data() ?? {}, mode === "remove");
    items.push({ p, a: mode === "remove" ? 0 : 1 });
  }
  if (mode === "set") {   // everything currently assigned to the member but not in the new list is removed
    const cur = await db.collection(`users/${a.rootId}/properties`).where("assignedAgentUids", "array-contains", memberUid).get();
    for (const d of cur.docs) { const p = Number(d.id); if (!wanted.has(p)) { assertCanAssign(a, m, d.data(), true); items.push({ p, a: 0 }); } }
  }
  const f = await createOrResume(db, a, `assign|${memberUid}|${mode}|${[...items].map((x) => `${x.p}:${x.a}`).sort().join(",")}`, () => ({ kind: "assign", memberUid, items }));
  await writeAudit(db, a.rootId, actorRef(a), "property.assign", { kind: "member", id: memberUid }, `${mode} ${items.length} propert${items.length === 1 ? "y" : "ies"} for ${memberUid}`, { id: `a_${f.id}` }).catch(() => undefined);
  await runFanout(db, a.rootId, f.id);
  return f.id;
}

export async function startMove(db: admin.firestore.Firestore, a: Actor, propertyId: number, toOfficeId: string): Promise<string> {
  if (a.role !== "owner") throw forbidden();
  if (!Number.isSafeInteger(Number(propertyId))) throw new HttpsError("invalid-argument", "propertyId required");
  if (!toOfficeId) throw new HttpsError("invalid-argument", "toOfficeId required");
  if (toOfficeId !== HO_OFFICE_ID) {
    const o = (await db.doc(`users/${a.rootId}/offices/${toOfficeId}`).get()).data();
    if (!o || o.status !== "active") throw new HttpsError("not-found", "office-required");
  }
  const p = await db.doc(`users/${a.rootId}/properties/${propertyId}`).get();
  if (!p.exists) throw new HttpsError("not-found", "Property not found.");
  const f = await createOrResume(db, a, `move|${propertyId}|${toOfficeId}`, () => ({ kind: "move", items: [{ p: Number(propertyId), to: toOfficeId }] }));
  await writeAudit(db, a.rootId, actorRef(a), "property.move", { kind: "property", id: String(propertyId) }, `Moved property ${propertyId} from ${p.data()?.officeId || HO_OFFICE_ID} to ${toOfficeId}`, { id: `m_${f.id}` }).catch(() => undefined);
  await runFanout(db, a.rootId, f.id);
  return f.id;
}

/** Hourly safety net (called from jobPmsConflictNag): finish fan-outs that ran out of time or were interrupted. */
export async function resumeStalledFanouts(db: admin.firestore.Firestore, budgetMs = 120_000): Promise<number> {
  const cutoff = new Date(Date.now() - 10 * 60_000).toISOString();
  const q = await db.collection("pmsFanoutQueue").where("status", "==", "running").limit(50).get();
  let n = 0;
  for (const d of q.docs) {
    const { rootId, id, updatedAt } = d.data() as { rootId: string; id: string; updatedAt: string };
    if (!rootId || !id || updatedAt > cutoff) continue;
    try { await runFanout(db, rootId, id, budgetMs); n++; } catch (e) { console.error("resume fanout", d.id, (e as Error).message); }
  }
  return n;
}

export const pmsAssignProperties = onCall({ region: REGION, memory: "512MiB", timeoutSeconds: 540, maxInstances: 10, cors: true },
  async (req): Promise<{ fanoutId: string }> => {
    const db = plotDb(); const a = await resolveActor(db, req.auth);
    const d = (req.data ?? {}) as { memberUid?: string; propertyIds?: number[]; mode?: "set" | "add" | "remove" };
    if (!d.memberUid || !Array.isArray(d.propertyIds) || !d.mode) throw new HttpsError("invalid-argument", "memberUid, propertyIds and mode are required");
    return { fanoutId: await startAssign(db, a, d.memberUid, d.propertyIds, d.mode) };
  });

export const pmsMoveProperty = onCall({ region: REGION, memory: "512MiB", timeoutSeconds: 540, maxInstances: 5, cors: true },
  async (req): Promise<{ fanoutId: string }> => {
    const db = plotDb(); const a = await resolveActor(db, req.auth);
    const d = (req.data ?? {}) as { propertyId?: number; toOfficeId?: string };
    return { fanoutId: await startMove(db, a, Number(d.propertyId), String(d.toOfficeId ?? "")) };
  });
