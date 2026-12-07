// One-off population of the ledger from invoices that already exist. Resumable: the cursor lives in creditMeta/backfill.
import type * as admin from "firebase-admin";
import { normalizeKePhone, computePhoneKey } from "../mychama/config";
import { KE_MOBILE } from "../landlordWatch/constants";
import { paysFor, personOf, refreshProfile, srcKeyOf, toObligation, type Contact } from "./store";

type Db = admin.firestore.Firestore;

export async function backfillUser(db: Db, uid: string, nowMs: number): Promise<{ invoices: number; subjects: number }> {
  const [tSnap, pSnap] = await Promise.all([db.collection(`users/${uid}/tenants`).get(), db.collection(`users/${uid}/properties`).get()]);
  const tenants = new Map(tSnap.docs.map((d) => [d.id, d.data()]));
  const restrictedProps = new Set(pSnap.docs.filter((d) => d.data().isRestricted === true).map((d) => String(d.data().localId ?? d.id)));
  const touched = new Map<string, Contact | undefined>();
  const writer = db.bulkWriter();
  const src = srcKeyOf(uid);
  let invoices = 0, last: FirebaseFirestore.QueryDocumentSnapshot | undefined;
  for (;;) {
    let q = db.collection(`users/${uid}/invoices`).orderBy("__name__").limit(300);
    if (last) q = q.startAfter(last);
    const snap = await q.get();
    if (snap.empty) break;
    for (const d of snap.docs) {
      const inv = d.data();
      const t = tenants.get(String(inv.tenantId ?? ""));
      if (inv.deleted === true || (t && (t.isRestricted === true || t.deleted === true)) || restrictedProps.has(String(inv.propertyId))) continue;
      const rows = Number(inv.amountPaid) > 0 ? (await d.ref.collection("payments").get()).docs.map((x) => x.data()) : [];
      const o = toObligation(uid, d.id, inv, paysFor(inv, rows, nowMs), personOf(t, inv.tenantId));
      if (!o) continue;
      writer.set(db.collection("creditLedger").doc(o.subject.key).collection("obligations").doc(`${src}_${d.id}`.replace(/[\/\s]/g, "_").slice(0, 120)), o.doc);
      const phone = normalizeKePhone(String(t?.phone ?? ""));
      touched.set(o.subject.key, t?.name && KE_MOBILE.test(phone) ? { name: String(t.name).slice(0, 80), phone, phoneKey: computePhoneKey(phone) } : touched.get(o.subject.key));
      invoices++;
    }
    last = snap.docs[snap.docs.length - 1];
  }
  await writer.close();
  for (const [key, contact] of touched) await refreshProfile(db, key, contact ? { contact } : {}, nowMs);
  return { invoices, subjects: touched.size };
}

export async function backfillStep(db: Db, nowMs: number, budgetMs: number): Promise<{ done: boolean; users: number; invoices: number }> {
  const metaRef = db.doc("creditMeta/backfill");
  const meta = (await metaRef.get()).data() as { lastUid?: string; done?: boolean } | undefined;
  if (meta?.done) return { done: true, users: 0, invoices: 0 };
  const t0 = Date.now();
  let users = 0, invoices = 0, lastUid = meta?.lastUid;
  for (;;) {
    let q = db.collection("users").orderBy("__name__").limit(20);
    if (lastUid) q = q.startAfter(lastUid);
    const snap = await q.get();
    if (snap.empty) { await metaRef.set({ done: true, lastUid: lastUid ?? null, finishedAt: nowMs }, { merge: true }); return { done: true, users, invoices }; }
    for (const u of snap.docs) {
      if (Date.now() - t0 > budgetMs) { await metaRef.set({ lastUid, done: false, updatedAt: nowMs }, { merge: true }); return { done: false, users, invoices }; }
      try { invoices += (await backfillUser(db, u.id, nowMs)).invoices; } catch (e) { console.error("credit backfill: user failed", u.id, (e as Error).message); }
      lastUid = u.id; users++;
    }
    await metaRef.set({ lastUid, done: false, updatedAt: nowMs }, { merge: true });
  }
}
