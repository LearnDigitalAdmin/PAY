// pmsCreateOffice (atomic: office + admin + staffPay), pmsSetOfficePaystack, pmsConvertToAgency.
import * as admin from "firebase-admin";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { BUNDLE_SECRETS } from "../secretsBundle";
import { REGION, plotDb } from "../mychama/config";
import { auditEntry } from "./audit";
import { actorRef, requireRole, resolveActor, type Actor } from "./authz";
import { memberClaims, writeClaims } from "./claims";
import { buildMember, memberUserDoc, prepareIdentity, recountMembers, sendInvite, validatePay, validatePerson, type PayInput, type Person } from "./members";
import { nowIso, ownerAuthUid } from "./notify";
import { assertRoomFor, planAllowsAgency } from "./plans";
import { HO_OFFICE_ID, type Office } from "./types";

const CODE = /^[A-Z]{2,4}$/;
export const slugify = (s: string): string => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30);

export const pmsCreateOffice = onCall({ region: REGION, memory: "512MiB", timeoutSeconds: 120, maxInstances: 5, cors: true, secrets: BUNDLE_SECRETS },
  async (req): Promise<{ officeId: string; adminUid: string }> => {
    const db = plotDb();
    const a = await resolveActor(db, req.auth);
    requireRole(a, "owner");
    return createOfficeCore(db, a, req.data);
  });

/** The whole of pmsCreateOffice behind an already-resolved owner Actor, so Desk (via pmsDeskAdmin) runs the very same checks, plan limits and transaction. */
export async function createOfficeCore(db: admin.firestore.Firestore, a: Actor, data: unknown): Promise<{ officeId: string; adminUid: string }> {
    if (a.root.accountType !== "agency") throw new HttpsError("failed-precondition", "not-agency");
    const d = (data ?? {}) as { name?: string; code?: string; admin?: { person?: Person; existingUid?: string; confirmLinkExisting?: boolean; pay?: PayInput } };
    if (!d.admin || !d.admin.person) throw new HttpsError("failed-precondition", "admin-required");   // an office without an admin is impossible
    const name = String(d.name ?? "").trim(), code = String(d.code ?? "").trim().toUpperCase();
    if (name.length < 2 || name.length > 80) throw new HttpsError("invalid-argument", "name");
    if (!CODE.test(code)) throw new HttpsError("invalid-argument", "code must be 2-4 letters");
    const person = validatePerson(d.admin.person);
    const pay = validatePay("office_admin", d.admin.pay, true)!;
    const base = slugify(name);
    if (!base || base === "ho") throw new HttpsError("invalid-argument", "name");

    // identity first (creates the Auth user for a new admin): everything after it is one transaction, rolled back by deleting that login on failure
    const counts0 = await recountMembers(db, a.rootId);
    assertRoomFor("offices", a.root.tier, a.root.entitlements, counts0);
    const prep = await prepareIdentity(db, a, { person, existingUid: d.admin.existingUid, confirmLinkExisting: d.admin.confirmLinkExisting });

    const offices = db.collection(`users/${a.rootId}/offices`);
    let officeId = "";
    let adminMember;
    try {
      await db.runTransaction(async (t) => {
        const live = await t.get(offices.where("status", "in", ["active", "suspended"]));   // re-checked inside the transaction: two owners' tabs cannot both pass
        assertRoomFor("offices", a.root.tier, a.root.entitlements, { ...counts0, offices: live.size });
        const dupe = await t.get(offices.where("code", "==", code));
        if (dupe.docs.some((x) => x.data().status !== "closed")) throw new HttpsError("already-exists", "office-code-taken");
        const cand = [base, ...[2, 3, 4, 5, 6].map((n) => `${base}-${n}`)].slice(0, 6);
        const taken = await Promise.all(cand.map((c) => t.get(offices.doc(c))));
        const free = cand.find((c, i) => !taken[i].exists);
        if (!free) throw new HttpsError("already-exists", "office-id-taken");
        officeId = free;

        const at = nowIso();
        const built = buildMember(a, { role: "office_admin", officeId, person, pay, scope: "office", existingUid: d.admin!.existingUid, invite: "sms" }, prep);
        adminMember = built.member;
        const office: Office = { id: officeId, name, code, adminUid: built.member.uid, status: "active", paystackMode: "ho", smsTokenPolicy: "shared", createdAt: at, createdBy: actorRef(a) };
        t.create(offices.doc(officeId), office);
        t.create(db.doc(`${built.collection}/${built.member.uid}`), built.member);
        t.set(db.doc(`users/${a.rootId}`), { multiUser: true }, { merge: true });   // contract 16.1
        if (!prep.linked) t.set(db.doc(`users/${person.nationalId}`), memberUserDoc(person, prep.authUid, a.rootId), { merge: true });
        t.set(db.doc(`users/${a.rootId}/staffPay/${built.member.uid}`), { memberUid: built.member.uid, officeId, memberRole: "office_admin", ...pay, updatedAt: at });
        const au = auditEntry(db, a.rootId, { actor: actorRef(a), officeId, action: "office.create", entity: { kind: "office", id: officeId }, summary: `Created office ${name} (${code}) with admin ${built.member.name}` });
        t.set(au.ref, au.data);
      });
    } catch (e) {
      if (!prep.linked) await admin.auth().deleteUser(prep.authUid).catch(() => undefined);
      throw e;
    }
    const m = adminMember as unknown as import("./types").PmsMember;
    try { await writeClaims(m.uid, memberClaims(m)); } catch (e) { console.error("claims for new office admin failed (pmsRefreshClaims fixes it):", (e as Error).message); }
    await sendInvite(db, a, { role: "office_admin", officeId, person }, prep, m.uid);
    await db.doc(`users/${a.rootId}`).set({ multiUser: true, memberCounts: await recountMembers(db, a.rootId) }, { merge: true });
    return { officeId, adminUid: m.uid };
}

export const pmsSetOfficePaystack = onCall({ region: REGION, memory: "256MiB", timeoutSeconds: 30, maxInstances: 5, cors: true },
  async (req): Promise<{ ok: true }> => {
    const db = plotDb();
    const a = await resolveActor(db, req.auth);
    requireRole(a, "owner");
    const d = (req.data ?? {}) as { officeId?: string; mode?: string };
    if (!d.officeId || d.officeId === HO_OFFICE_ID || !["ho", "own"].includes(String(d.mode))) throw new HttpsError("invalid-argument", "officeId and mode (ho|own) required");
    const ref = db.doc(`users/${a.rootId}/offices/${d.officeId}`);
    const o = await ref.get();
    if (!o.exists) throw new HttpsError("not-found", "office-required");
    await ref.update({ paystackMode: d.mode });   // paymentInfo is kept: switching back to 'own' later does not lose the office's account
    const au = auditEntry(db, a.rootId, { actor: actorRef(a), officeId: d.officeId, action: "office.paystack", entity: { kind: "office", id: d.officeId }, summary: `Paystack mode set to ${d.mode}` });
    await au.ref.set(au.data);
    return { ok: true };
  });

export const pmsConvertToAgency = onCall({ region: REGION, memory: "256MiB", timeoutSeconds: 30, maxInstances: 5, cors: true },
  async (req): Promise<{ ok: true }> => {
    const db = plotDb();
    const a = await resolveActor(db, req.auth);
    requireRole(a, "owner");
    const d = (req.data ?? {}) as { confirmHeadOfficeAdmin?: unknown; companyName?: string };
    if (d.confirmHeadOfficeAdmin !== true) throw new HttpsError("invalid-argument", "confirm-head-office-admin");
    const companyName = String(d.companyName ?? "").trim();
    if (companyName.length < 2 || companyName.length > 100) throw new HttpsError("invalid-argument", "companyName");
    if (a.root.accountType === "agency") return { ok: true };   // idempotent
    if (!planAllowsAgency(a.root.tier, a.root.entitlements)) throw new HttpsError("resource-exhausted", "plan-limit", { limit: 0, have: 0, feature: "agency" });
    const counts = await recountMembers(db, a.rootId);
    if (counts.staff > 0) throw new HttpsError("failed-precondition", "remove-landlord-staff-first");   // manager/caretaker do not exist on agency accounts in v1
    await db.doc(`users/${a.rootId}`).set({ accountType: "agency", multiUser: true, company: companyName, hoConfirmedAt: nowIso(), hoAdminUid: ownerAuthUid(a.rootId, a.root), memberCounts: counts }, { merge: true });
    const au = auditEntry(db, a.rootId, { actor: actorRef(a), officeId: HO_OFFICE_ID, action: "account.convert", entity: { kind: "account", id: a.rootId }, summary: `Converted to agency ${companyName}` });
    await au.ref.set(au.data);
    return { ok: true };
  });
