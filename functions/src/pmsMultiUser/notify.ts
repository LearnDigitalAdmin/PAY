// In-app notifications, SMS and token reservation for multi-user flows.
import * as admin from "firebase-admin";
import { sendHpSms } from "../hpSms";
import { checkSafaricomPhone } from "../phone/safaricom";
import { sendEmail } from "../email/brevo";
import { HO_OFFICE_ID, type NotificationDoc } from "./types";

export const nowIso = (): string => new Date().toISOString();
export const ownerAuthUid = (rootId: string, root: Record<string, any>): string => (typeof root.firebaseAuthUid === "string" && root.firebaseAuthUid) || rootId;

/** Deterministic id => re-running a job or a retried callable never duplicates a notification. */
export function notificationSet(db: admin.firestore.Firestore, rootId: string, id: string, n: Omit<NotificationDoc, "id" | "createdAt">): { ref: admin.firestore.DocumentReference; data: NotificationDoc } {
  return { ref: db.doc(`users/${rootId}/notifications/${id}`), data: JSON.parse(JSON.stringify({ ...n, id, createdAt: nowIso() })) as NotificationDoc };
}

export async function notifyOnce(db: admin.firestore.Firestore, rootId: string, id: string, n: Omit<NotificationDoc, "id" | "createdAt">): Promise<void> {
  const { ref, data } = notificationSet(db, rootId, id, n);
  try { await ref.create(data); } catch (e: any) { if (e?.code === 6) return; throw e; }   // 6 = ALREADY_EXISTS: nothing new, no second email
  const to = await emailOf(db, n.toUid); if (to) await sendEmail(db, { to, subject: n.title, text: n.body, kind: "notice", tag: `pms-${n.kind}` });
}

/** Email of a person: member doc first, then users doc (owner). "" when unknown. */
export async function emailOf(db: admin.firestore.Firestore, uid: string): Promise<string> {
  try {
    for (const c of ["pms_officers", "pms_agents", "pms_staff"]) { const e = (await db.doc(`${c}/${uid}`).get()).data()?.email; if (typeof e === "string" && e) return e; }
    const u = await db.doc(`users/${uid}`).get(); if (u.exists && u.data()?.email) return String(u.data()!.email);
    const byAuth = await db.collection("users").where("firebaseAuthUid", "==", uid).limit(1).get();
    return byAuth.empty ? "" : String(byAuth.docs[0].data().email ?? "");
  } catch { return ""; }
}

/** The people who must hear about something in an office: its admin (not HO) and the owner. */
export async function officeAudience(db: admin.firestore.Firestore, rootId: string, root: Record<string, any>, officeId: string): Promise<{ owner: string; officeAdmin: string | null }> {
  let officeAdmin: string | null = null;
  if (officeId && officeId !== HO_OFFICE_ID) officeAdmin = ((await db.doc(`users/${rootId}/offices/${officeId}`).get()).data()?.adminUid as string | undefined) ?? null;
  return { owner: ownerAuthUid(rootId, root), officeAdmin };
}

/** Phone of a person: member doc first, then users doc (owner). "" when unknown. */
export async function phoneOf(db: admin.firestore.Firestore, uid: string): Promise<string> {
  for (const c of ["pms_officers", "pms_agents", "pms_staff"]) {
    const p = (await db.doc(`${c}/${uid}`).get()).data()?.phone;
    if (typeof p === "string" && p) return p;
  }
  const u = await db.doc(`users/${uid}`).get();
  if (u.exists && u.data()?.phone) return String(u.data()!.phone);
  const byAuth = await db.collection("users").where("firebaseAuthUid", "==", uid).limit(1).get();
  return byAuth.empty ? "" : String(byAuth.docs[0].data().phone ?? "");
}

/** Never throws. Callers must bind `secrets: BUNDLE_SECRETS`. */
export async function sendSms(phone: string, message: string, track?: { product: string; ref?: string }): Promise<boolean> {
  try {
    const c = checkSafaricomPhone(phone);
    if (!c.ok) return false;
    const r = await sendHpSms({ mobile: c.msisdn, message, track });
    return r.success === true;
  } catch (e: any) { console.error("pmsMultiUser sendSms failed:", e?.message || e); return false; }
}

/**
 * Charge `n` SMS tokens to the ROOT's pool, honouring Office.smsTokenPolicy ('shared' | {monthlyCap}).
 * Returns false (and charges nothing) when the pool is empty or the office cap would be exceeded.
 */
export async function reserveTokens(db: admin.firestore.Firestore, rootId: string, officeId: string, n: number): Promise<boolean> {
  if (n <= 0) return true;
  const rootRef = db.doc(`users/${rootId}`);
  const officeRef = officeId && officeId !== HO_OFFICE_ID ? db.doc(`users/${rootId}/offices/${officeId}`) : null;
  const month = nowIso().slice(0, 7);
  const usageRef = officeRef ? db.doc(`users/${rootId}/offices/${officeId}/smsUsage/${month}`) : null;
  return db.runTransaction(async (t) => {
    const [root, office, usage] = await Promise.all([t.get(rootRef), officeRef ? t.get(officeRef) : null, usageRef ? t.get(usageRef) : null]);
    if ((Number(root.data()?.tokens) || 0) < n) return false;
    const policy = office?.data()?.smsTokenPolicy;
    if (policy && typeof policy === "object" && Number.isFinite(policy.monthlyCap)) {
      if ((Number(usage?.data()?.used) || 0) + n > policy.monthlyCap) return false;
    }
    t.update(rootRef, { tokens: admin.firestore.FieldValue.increment(-n) });
    if (usageRef) t.set(usageRef, { used: admin.firestore.FieldValue.increment(n), month }, { merge: true });
    return true;
  });
}
export async function refundTokens(db: admin.firestore.Firestore, rootId: string, officeId: string, n: number): Promise<void> {
  await db.doc(`users/${rootId}`).update({ tokens: admin.firestore.FieldValue.increment(n) });
  if (officeId && officeId !== HO_OFFICE_ID) await db.doc(`users/${rootId}/offices/${officeId}/smsUsage/${nowIso().slice(0, 7)}`).set({ used: admin.firestore.FieldValue.increment(-n) }, { merge: true });
}
