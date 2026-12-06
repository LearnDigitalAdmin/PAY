// pmsTenantTransfer: hand a tenant over from one organisation (landlord root) to another, with the receiving side's consent.
//   create  (owner / office admin / manager of the tenant's office)  -> one-time code, valid 14 days
//   accept  (owner / office admin of the RECEIVING organisation)     -> returns the tenant's details to pre-fill the new lease
//   cancel  (sending side)                                           -> withdraws a pending code
//   list    (sending side)                                           -> this organisation's transfers
// Nothing is deleted and no money moves: the old row stays (the old landlord decides the move-out with the normal move-out flow) and
// any unpaid invoices stay owed to the old landlord, so the tenant sees BOTH while they exist (PAY and the WhatsApp bot list every unpaid invoice).
// Moving a tenant between offices of ONE organisation is done by moving the property (pmsMoveProperty) or by adding the extra unit in PMS.
import { randomBytes } from "crypto";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { REGION, plotDb } from "../mychama/config";
import { auditEntry } from "./audit";
import { actorRef, forbidden, requireRole, resolveActor, str } from "./authz";
import { nowIso } from "./notify";
import { HO_OFFICE_ID } from "./types";

const COL = "pmsTenantTransfers";
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const newCode = (): string => Array.from(randomBytes(10), (b) => ALPHABET[b % ALPHABET.length]).join("");
const TTL_MS = 14 * 24 * 60 * 60 * 1000;

interface Snapshot { name: string; phone: string; email: string; localId: string; holderId: string; unitNumber: string; propertyId: string }
const s = (v: unknown): string => (v == null ? "" : String(v)).slice(0, 200);

export const pmsTenantTransfer = onCall({ region: REGION, memory: "256MiB", timeoutSeconds: 60, maxInstances: 10, cors: true },
  async (req): Promise<Record<string, unknown>> => {
    const db = plotDb();
    const a = await resolveActor(db, req.auth);
    const d = (req.data ?? {}) as { op?: string; tenantLocalId?: string | number; code?: string };
    const op = String(d.op ?? "");

    if (op === "create") {
      requireRole(a, "owner", "office_admin", "manager");
      const tid = str(String(d.tenantLocalId ?? ""), "tenantLocalId", 40);
      const tRef = db.doc(`users/${a.rootId}/tenants/${tid}`);
      const t = await tRef.get();
      const td = t.data();
      if (!t.exists || !td || td.deleted === true) throw new HttpsError("not-found", "Tenant not found.");
      const officeId = String(td.officeId || HO_OFFICE_ID);
      if (a.role !== "owner" && a.officeId !== officeId) throw forbidden();
      const open = await db.collection(COL).where("fromRootId", "==", a.rootId).where("fromTenantId", "==", tid).where("status", "==", "pending").limit(5).get();
      const live = open.docs.find((x) => String(x.data().expiresAt) > nowIso());
      if (live) return { code: live.id, expiresAt: live.data().expiresAt };   // one live code per tenant
      const code = newCode();
      const snapshot: Snapshot = { name: s(td.name), phone: s(td.phone), email: s(td.email), localId: s(td.localId ?? tid), holderId: s(td.holderId || td.localId || tid), unitNumber: s(td.unitNumber), propertyId: s(td.propertyId) };
      const at = nowIso(), expiresAt = new Date(Date.now() + TTL_MS).toISOString();
      const au = auditEntry(db, a.rootId, { actor: actorRef(a), officeId, action: "tenant.transfer.create", entity: { kind: "tenant", id: tid }, summary: `Transfer code created for tenant ${tid}` });
      const batch = db.batch();
      batch.set(db.collection(COL).doc(code), { id: code, status: "pending", fromRootId: a.rootId, fromOfficeId: officeId, fromTenantId: tid, snapshot, createdBy: actorRef(a), createdAt: at, expiresAt });
      batch.set(au.ref, au.data);
      await batch.commit();
      return { code, expiresAt };
    }

    if (op === "accept") {
      requireRole(a, "owner", "office_admin");
      const code = str(String(d.code ?? "").toUpperCase().replace(/[^A-Z0-9]/g, ""), "code", 20);
      const ref = db.collection(COL).doc(code);
      return db.runTransaction(async (t) => {
        const snap = await t.get(ref);
        const x = snap.data();
        if (!snap.exists || !x) throw new HttpsError("not-found", "code-not-found");
        if (x.fromRootId === a.rootId) throw new HttpsError("failed-precondition", "same-organisation");   // offices of one organisation: move the property or add the unit instead
        if (x.status === "accepted" && x.toRootId === a.rootId) return { ok: true, tenant: x.snapshot, alreadyAccepted: true };   // retry-safe
        if (x.status !== "pending") throw new HttpsError("failed-precondition", `code-${x.status}`);
        if (String(x.expiresAt) < nowIso()) throw new HttpsError("failed-precondition", "code-expired");
        const at = nowIso();
        const srcRef = db.doc(`users/${x.fromRootId}/tenants/${x.fromTenantId}`);
        const src = await t.get(srcRef);
        t.update(ref, { status: "accepted", toRootId: a.rootId, toOfficeId: a.officeId, acceptedBy: actorRef(a), acceptedAt: at });
        t.set(db.doc(`users/${a.rootId}/tenantLinks/${code}`), { id: code, fromRootId: x.fromRootId, snapshot: x.snapshot, acceptedBy: actorRef(a), acceptedAt: at });
        if (src.exists) t.update(srcRef, { transferStatus: "accepted", transferId: code, transferredAt: at, updatedAt: at, lastModified: at });
        const a1 = auditEntry(db, a.rootId, { actor: actorRef(a), officeId: a.officeId, action: "tenant.transfer.accept", entity: { kind: "tenant", id: String(x.snapshot?.localId ?? "") }, summary: `Accepted tenant transfer ${code}` });
        const a2 = auditEntry(db, x.fromRootId, { actor: actorRef(a), officeId: x.fromOfficeId, action: "tenant.transfer.accepted", entity: { kind: "tenant", id: String(x.fromTenantId) }, summary: `Tenant ${x.fromTenantId} transfer ${code} accepted by another organisation` });
        t.set(a1.ref, a1.data); t.set(a2.ref, a2.data);
        return { ok: true, tenant: x.snapshot };
      });
    }

    if (op === "cancel") {
      requireRole(a, "owner", "office_admin", "manager");
      const code = str(String(d.code ?? "").toUpperCase(), "code", 20);
      const ref = db.collection(COL).doc(code);
      const x = (await ref.get()).data();
      if (!x || x.fromRootId !== a.rootId) throw new HttpsError("not-found", "code-not-found");
      if (a.role !== "owner" && a.officeId !== x.fromOfficeId) throw forbidden();
      if (x.status !== "pending") throw new HttpsError("failed-precondition", `code-${x.status}`);
      await ref.update({ status: "cancelled", cancelledBy: actorRef(a), cancelledAt: nowIso() });
      return { ok: true };
    }

    if (op === "list") {
      requireRole(a, "owner", "office_admin", "manager");
      const q = await db.collection(COL).where("fromRootId", "==", a.rootId).limit(100).get();
      const rows = q.docs.map((z) => z.data()).filter((z) => a.role === "owner" || z.fromOfficeId === a.officeId)
        .map((z) => ({ code: z.id, status: z.status, tenantId: z.fromTenantId, name: z.snapshot?.name, createdAt: z.createdAt, expiresAt: z.expiresAt, acceptedAt: z.acceptedAt ?? null }))
        .sort((p, r) => String(r.createdAt).localeCompare(String(p.createdAt)));
      return { transfers: rows };
    }

    throw new HttpsError("invalid-argument", "op must be create, accept, cancel or list");
  });
