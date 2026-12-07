// pmsDecideMoveOut: agents and caretakers REQUEST (client-created MoveOutRequest), the office admin / manager / owner decides.
// Confirming deactivates the tenant doc (isActive=false, leaseEnd=moveOutDate). Unit occupancy is derived from tenants on the
// device (Database.tsx), so it is not written here.
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { REGION, plotDb } from "../mychama/config";
import { auditEntry } from "./audit";
import { actorRef, canDecideMoveOut, forbidden, resolveActor } from "./authz";
import { BUNDLE_SECRETS } from "../secretsBundle";
import { notificationSet, nowIso, refundTokens, reserveTokens, sendSms } from "./notify";
import type { MoveOutRequest } from "./types";

export const pmsDecideMoveOut = onCall({ region: REGION, memory: "256MiB", timeoutSeconds: 60, maxInstances: 10, cors: true, secrets: BUNDLE_SECRETS },
  async (req): Promise<{ ok: true }> => {
    const db = plotDb();
    const a = await resolveActor(db, req.auth);
    const d = (req.data ?? {}) as { requestId?: string; decision?: string };
    if (!d.requestId || !["confirmed", "rejected"].includes(String(d.decision))) throw new HttpsError("invalid-argument", "requestId and decision required");
    const decision = d.decision as "confirmed" | "rejected";
    const rRef = db.doc(`users/${a.rootId}/moveOutRequests/${d.requestId}`);
    await db.runTransaction(async (t) => {
      const rs = await t.get(rRef);
      if (!rs.exists) throw new HttpsError("not-found", "Request not found.");
      const r = rs.data() as MoveOutRequest;
      if (!canDecideMoveOut(a, r.officeId)) throw forbidden();
      if (r.status !== "pending") { if (r.status === decision) return; throw new HttpsError("failed-precondition", "already-decided"); }
      const tRef = db.doc(`users/${a.rootId}/tenants/${r.tenantId}`);
      const tenant = decision === "confirmed" ? await t.get(tRef) : null;
      const at = nowIso();
      t.update(rRef, { status: decision, decidedBy: actorRef(a), decidedAt: at });
      if (tenant?.exists) t.update(tRef, { isActive: false, leaseEnd: r.moveOutDate, movedOutAt: at, moveOutRequestId: r.id, updatedAt: at, lastModified: at, updatedBy: actorRef(a) });
      const au = auditEntry(db, a.rootId, { actor: actorRef(a), officeId: r.officeId, action: decision === "confirmed" ? "tenant.moveout" : "tenant.moveout.reject", entity: { kind: "tenant", id: String(r.tenantId) }, summary: `Move-out ${decision} for tenant ${r.tenantId} (${r.moveOutDate})` });
      t.set(au.ref, au.data);
      if (r.requestedBy?.uid && r.requestedBy.uid !== a.uid) {
        const n = notificationSet(db, a.rootId, `mo_${r.id}_${r.requestedBy.uid}`, { toUid: r.requestedBy.uid, kind: "move_out", title: `Move-out ${decision}`, body: `Tenant ${r.tenantId}, move-out ${r.moveOutDate}.`, link: `/tenants/${r.tenantId}`, persistent: false });
        t.set(n.ref, n.data);
      }
    });
    // Tenant-originated request (from PAY): close the lease on confirm and tell the tenant either way. Never fails the decision.
    try {
      const r = (await rRef.get()).data() as (MoveOutRequest & { source?: string; leaseId?: string; tenantPhone?: string }) | undefined;
      if (r?.source === "tenant" && r.leaseId && r.tenantPhone) {
        const lRef = db.doc(`pmsLeases/${r.leaseId}`); const l = (await lRef.get()).data();
        if (l && l.rootId === a.rootId) {
          if (decision === "confirmed") await lRef.update({ status: "terminated", terminatedAt: nowIso(), updatedAt: nowIso() });
          const rq = await db.collection("pmsLeaseRequests").where("leaseId", "==", r.leaseId).where("moveOutRequestId", "==", r.id).limit(1).get();
          if (!rq.empty) await rq.docs[0].ref.update({ status: decision === "confirmed" ? "approved" : "rejected", decidedBy: actorRef(a), decidedAt: nowIso() });
          const msg = decision === "confirmed" ? `Hi, your move-out for ${l.unitNumber} on ${r.moveOutDate} is confirmed. Please settle any balance at pay.samuhia.co.ke` : `Hi, your move-out request for ${l.unitNumber} was not approved. Please contact your landlord/agent.`;
          const n = Math.max(1, Math.ceil(msg.length / 144));
          if (await reserveTokens(db, a.rootId, r.officeId, n)) { if (!(await sendSms(r.tenantPhone, msg, { product: "lease", ref: r.leaseId }))) await refundTokens(db, a.rootId, r.officeId, n); }
        }
      }
    } catch (e) { console.error("moveOut lease follow-up", (e as Error).message); }
    return { ok: true };
  });
