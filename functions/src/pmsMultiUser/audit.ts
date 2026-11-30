// users/{rootId}/audit/{id} — append-only. Every callable that changes members, offices, money or assignments writes one.
import type * as admin from "firebase-admin";
import type { ActorRef, AuditEntry } from "./types";

export function auditEntry(db: admin.firestore.Firestore, rootId: string, e: Omit<AuditEntry, "id" | "at"> & { id?: string }): { ref: admin.firestore.DocumentReference; data: AuditEntry } {
  const ref = e.id ? db.doc(`users/${rootId}/audit/${e.id}`) : db.collection(`users/${rootId}/audit`).doc();
  const data: AuditEntry = { ...e, id: ref.id, at: new Date().toISOString(), summary: String(e.summary).slice(0, 200) } as AuditEntry;
  return { ref, data: JSON.parse(JSON.stringify(data)) as AuditEntry };   // strips undefined
}

export async function writeAudit(db: admin.firestore.Firestore, rootId: string, actor: ActorRef, action: string, entity: { kind: string; id: string }, summary: string, extra?: { before?: unknown; after?: unknown; id?: string }): Promise<void> {
  const { ref, data } = auditEntry(db, rootId, { actor, officeId: actor.officeId, action, entity, summary, ...extra });
  await ref.set(data);
}
