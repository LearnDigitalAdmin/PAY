// pmsCreateMember / pmsUpdateMember / pmsSetMemberStatus (contract section 9).
import * as admin from "firebase-admin";
import { randomBytes } from "crypto";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { BUNDLE_SECRETS } from "../secretsBundle";
import { REGION, plotDb } from "../mychama/config";
import { checkSafaricomPhone } from "../phone/safaricom";
import { normalizeEmailKey } from "../identity/trialGuard";
import { auditEntry } from "./audit";
import { type Actor, actorRef, canManageMember, forbidden, resolveActor } from "./authz";
import { bumpMember, clearClaims, collectionOf, findMemberDoc, memberClaims, writeClaims } from "./claims";
import { assertLinkable, resolveMatches, toMasked } from "./identity";
import { nowIso, reserveTokens, sendSms } from "./notify";
import { assertRoomFor, counterFor, type MemberCounts } from "./plans";
import { startAssign } from "./fanout";
import { HO_OFFICE_ID, type MemberCollection, type PmsMember, type PmsRole, type ScopeMode, type StaffPay } from "./types";

type MemberRole = Exclude<PmsRole, "owner">;
export interface Person { name: string; phone: string; email: string; nationalId: string }
export type PayInput = Omit<StaffPay, "memberUid" | "updatedAt" | "officeId">;

const ROLES_BY_ACCOUNT: Record<string, MemberRole[]> = { landlord: ["manager", "caretaker"], agency: ["office_admin", "agent", "accountant"] };
const OFFICE_ROLES: MemberRole[] = ["office_admin", "agent"];

/** Fresh count (not the cached memberCounts) so a drifted counter can never let the plan limit be bypassed. */
export async function recountMembers(db: admin.firestore.Firestore, rootId: string): Promise<MemberCounts> {
  const live = ["invited", "active", "suspended"];
  const c = async (coll: MemberCollection, roles?: MemberRole[]): Promise<number> => {
    let q: admin.firestore.Query = db.collection(coll).where("rootId", "==", rootId).where("status", "in", live);
    if (roles) q = q.where("role", "in", roles);
    return (await q.count().get()).data().count;
  };
  const [staff, officeAdmins, agents, accountants, offices] = await Promise.all([
    c("pms_staff", ["manager", "caretaker"]), c("pms_officers"), c("pms_agents"), c("pms_staff", ["accountant"]),
    db.collection(`users/${rootId}/offices`).where("status", "in", ["active", "suspended"]).count().get().then((s) => s.data().count),
  ]);
  return { staff, officeAdmins, agents, accountants, offices };
}

export function validatePerson(p: Partial<Person> | undefined): Person {
  const name = String(p?.name ?? "").trim(), email = String(p?.email ?? "").trim(), nid = String(p?.nationalId ?? "").trim();
  if (name.length < 2 || name.length > 100) throw new HttpsError("invalid-argument", "A name is required.");
  if (!normalizeEmailKey(email)) throw new HttpsError("invalid-argument", "A valid email is required.");
  if (!/^[A-Za-z0-9]{5,15}$/.test(nid)) throw new HttpsError("invalid-argument", "A valid National ID is required.");
  const ph = checkSafaricomPhone(p?.phone);
  if (!ph.ok) throw new HttpsError("invalid-argument", ph.message);
  return { name, email: email.toLowerCase(), nationalId: nid, phone: ph.e164 };
}
export function validatePay(role: MemberRole, pay: PayInput | undefined, required: boolean): PayInput | null {
  if (!pay) { if (required) throw new HttpsError("invalid-argument", "pay-required"); return null; }
  const amount = Number(pay.amount), payDay = Number(pay.payDay);
  if (!(amount >= 0) || !Number.isFinite(amount)) throw new HttpsError("invalid-argument", "pay.amount must be a number");
  if (!Number.isInteger(payDay) || payDay < 1 || payDay > 28) throw new HttpsError("invalid-argument", "pay.payDay must be 1..28");
  const costCentre = pay.costCentre === "ho" ? "ho" : "office";
  if (!/^\d{4}-\d{2}-\d{2}/.test(String(pay.startDate ?? ""))) throw new HttpsError("invalid-argument", "pay.startDate required");
  void role;
  return { amount: Math.round(amount * 100) / 100, payDay, costCentre, startDate: String(pay.startDate), ...(pay.endDate ? { endDate: String(pay.endDate) } : {}) };
}
export function scopeFor(role: MemberRole, requested?: ScopeMode): ScopeMode {
  if (role === "agent") { if (requested && requested !== "office" && requested !== "assigned") throw new HttpsError("invalid-argument", "scope"); return requested ?? "office"; }
  if (role === "office_admin") return "office";
  if (role === "caretaker") return "assigned";   // caretakers see only assigned properties (section 4)
  return "account";
}

/** Shared by pmsCreateMember and pmsCreateOffice (the admin of a new office is created the same way). */
export interface CreateOpts {
  role: MemberRole; officeId: string; person: Person; pay: PayInput | null; scope: ScopeMode;
  existingUid?: string; confirmLinkExisting?: boolean; invite: "sms" | "none";
}
export interface Prepared { linked: boolean; authUid: string; existing?: Awaited<ReturnType<typeof resolveMatches>>[number]; tempPassword?: string }

/** Identity rules 1-4. Creates NOTHING yet for a link; for a new person creates the Auth user (so a later failure can be rolled back by the caller). */
export async function prepareIdentity(db: admin.firestore.Firestore, a: Actor, o: Pick<CreateOpts, "person" | "existingUid" | "confirmLinkExisting">): Promise<Prepared> {
  const matches = await resolveMatches(db, { email: o.person.email, nationalId: o.person.nationalId, phone: o.person.phone });
  if (!o.existingUid) {
    if (matches.length) throw new HttpsError("already-exists", "already-registered", { matches: matches.map(toMasked) });
    return createAuthUser(o.person);
  }
  if (o.confirmLinkExisting !== true) throw new HttpsError("invalid-argument", "confirmLinkExisting must be true to link an existing user");
  const m = matches.find((x) => x.uid === o.existingUid);
  if (!m) throw new HttpsError("failed-precondition", "link-mismatch");   // the admin may only link someone the server itself matched
  assertLinkable(m, a.rootId);
  try { await admin.auth().getUser(m.authUid); } catch { throw new HttpsError("failed-precondition", "no-auth-account"); }
  return { linked: true, authUid: m.authUid, existing: m };
}

async function createAuthUser(p: Person): Promise<Prepared> {
  const tempPassword = randomBytes(6).toString("base64").replace(/[^A-Za-z0-9]/g, "x").slice(0, 8) + "7a";
  try {
    const u = await admin.auth().createUser({ uid: p.nationalId, email: p.email, password: tempPassword, phoneNumber: p.phone, displayName: p.name, emailVerified: false, disabled: false });
    return { linked: false, authUid: u.uid, tempPassword };
  } catch (e: any) {
    if (["auth/email-already-exists", "auth/phone-number-already-exists", "auth/uid-already-exists"].includes(e?.code)) throw new HttpsError("already-exists", "already-registered", { matches: [], authOnly: true });
    throw new HttpsError("internal", `Failed to create user: ${e?.message}`);
  }
}

/** users/{nid}: the usual convention (id = National ID = uid) so findExistingAccount sees this person from now on. Marked as a member, never an owner. */
export function memberUserDoc(p: Person, authUid: string, rootId: string): Record<string, unknown> {
  return { id: p.nationalId, localId: p.nationalId, userId: p.nationalId, name: p.name, email: p.email, phone: p.phone, status: "active", firebaseAuthUid: authUid, creationType: "member", memberOf: rootId, tier: "free", type: "free", isTrial: false, storage: false, isPremium: false, tokens: 0, createdAt: admin.firestore.FieldValue.serverTimestamp(), updatedAt: admin.firestore.FieldValue.serverTimestamp() };
}

export function buildMember(a: Actor, o: CreateOpts, prep: Prepared): { member: PmsMember; collection: MemberCollection } {
  const at = nowIso();
  return {
    collection: collectionOf(o.role),
    member: {
      uid: prep.authUid, rootId: a.rootId, role: o.role, officeId: o.officeId, scope: o.scope, status: "invited",
      name: prep.existing ? String(prep.existing.data.name ?? o.person.name) : o.person.name, phone: o.person.phone, email: o.person.email, nationalId: o.person.nationalId,
      linkedExistingUser: prep.linked, invitedBy: actorRef(a), permVer: 1, createdAt: at, updatedAt: at,
    },
  };
}

/** Invite SMS from the root's token pool (office cap honoured). Never throws; true when it was sent. */
export async function sendInvite(db: admin.firestore.Firestore, a: Actor, o: Pick<CreateOpts, "role" | "officeId" | "person">, prep: Prepared, memberUid: string): Promise<boolean> {
  const account = String(a.root.company || a.root.name || "your account");
  const text = prep.linked
    ? `You were added to ${account} on Plot Yangu as ${o.role.replace("_", " ")}. Sign in with your existing details.`
    : `You were added to ${account} on Plot Yangu as ${o.role.replace("_", " ")}. Sign in at plotyangu.com with ${o.person.email} and password ${prep.tempPassword}. Change it after signing in.`;
  if (!(await reserveTokens(db, a.rootId, o.officeId, 1))) return false;
  const sent = await sendSms(o.person.phone, text, { product: "pms-invite", ref: `${a.rootId}/${memberUid}` });
  if (!sent) await db.doc(`users/${a.rootId}`).update({ tokens: admin.firestore.FieldValue.increment(1) });   // nothing went out: give the token back
  return sent;
}

/** Writes member doc, staffPay, (users doc), counts, audit, claims — then the invite SMS. */
export async function commitMember(db: admin.firestore.Firestore, a: Actor, o: CreateOpts, prep: Prepared): Promise<{ member: PmsMember; collection: MemberCollection; inviteSent: boolean }> {
  const { member, collection } = buildMember(a, o, prep);
  const batch = db.batch();
  batch.create(db.doc(`${collection}/${member.uid}`), member);
  batch.set(db.doc(`users/${a.rootId}`), { multiUser: true }, { merge: true });   // contract 16.1: turns the payment/invoice gate and delete rules on for this root
  if (!prep.linked) batch.set(db.doc(`users/${o.person.nationalId}`), memberUserDoc(o.person, prep.authUid, a.rootId), { merge: true });
  if (o.pay) batch.set(db.doc(`users/${a.rootId}/staffPay/${member.uid}`), { memberUid: member.uid, officeId: o.officeId, memberRole: o.role, ...o.pay, updatedAt: member.createdAt });
  const au = auditEntry(db, a.rootId, { actor: actorRef(a), officeId: o.officeId, action: "member.add", entity: { kind: "member", id: member.uid }, summary: `Added ${o.role} ${member.name}${prep.linked ? " (existing user linked)" : ""}` });
  batch.set(au.ref, au.data);
  await batch.commit();
  await writeClaims(member.uid, memberClaims(member));
  const inviteSent = o.invite === "sms" ? await sendInvite(db, a, o, prep, member.uid) : false;
  await db.doc(`users/${a.rootId}`).set({ multiUser: true, memberCounts: await recountMembers(db, a.rootId) }, { merge: true });
  return { member, collection, inviteSent };
}

export const pmsCreateMember = onCall({ region: REGION, memory: "512MiB", timeoutSeconds: 120, maxInstances: 10, cors: true, secrets: BUNDLE_SECRETS },
  async (req): Promise<{ uid: string; linked: boolean; collection: MemberCollection; inviteSent?: boolean }> => {
    const db = plotDb();
    const a = await resolveActor(db, req.auth);
    return createMemberCore(db, a, req.data);
  });

/** The whole of pmsCreateMember behind an already-resolved Actor (shared with Desk's pmsDeskAdmin). */
export async function createMemberCore(db: admin.firestore.Firestore, a: Actor, data: unknown): Promise<{ uid: string; linked: boolean; collection: MemberCollection; inviteSent?: boolean }> {
    const d = (data ?? {}) as Record<string, any>;
    const role = d.role as MemberRole;
    if (!["manager", "caretaker", "office_admin", "agent", "accountant"].includes(role)) throw new HttpsError("invalid-argument", "role");
    const accountType = a.root.accountType === "agency" ? "agency" : "landlord";
    if (!ROLES_BY_ACCOUNT[accountType].includes(role)) throw forbidden(`role ${role} is not available on a ${accountType} account`);

    // office rules: office_admin / agent live in a real office, everyone else is HO
    let officeId = HO_OFFICE_ID;
    if (OFFICE_ROLES.includes(role)) {
      officeId = String(d.officeId ?? "");
      if (!officeId || officeId === HO_OFFICE_ID) throw new HttpsError("failed-precondition", "office-required");
      const office = (await db.doc(`users/${a.rootId}/offices/${officeId}`).get()).data();
      if (!office || office.status !== "active") throw new HttpsError("failed-precondition", "office-required");
      if (role === "office_admin" && a.role !== "owner") throw forbidden();
      if (role === "office_admin") {   // admins arrive with pmsCreateOffice; a replacement is allowed only while the seat is empty
        const cur = office.adminUid ? await findMemberDoc(db, String(office.adminUid)) : null;
        if (cur && cur.member.status !== "removed") throw new HttpsError("failed-precondition", "office-has-admin");
      }
    }
    if (!canManageMember(a, { role, officeId })) throw forbidden();

    const person = validatePerson(d.person);
    const pay = validatePay(role, d.pay, OFFICE_ROLES.includes(role));
    const scope = scopeFor(role, d.scope);

    const counts = await recountMembers(db, a.rootId);
    assertRoomFor(counterFor(role), a.root.tier, a.root.entitlements, counts);

    const prep = await prepareIdentity(db, a, { person, existingUid: d.existingUid, confirmLinkExisting: d.confirmLinkExisting });
    let res;
    try {
      res = await commitMember(db, a, { role, officeId, person, pay, scope, existingUid: d.existingUid, invite: d.invite === "sms" ? "sms" : "none" }, prep);
    } catch (e) {
      if (!prep.linked) { await admin.auth().deleteUser(prep.authUid).catch(() => undefined); }   // do not leave an orphan login behind
      throw e;
    }
    if (Array.isArray(d.assignedPropertyIds) && d.assignedPropertyIds.length && (role === "agent" || role === "caretaker")) {
      await startAssign(db, a, res.member.uid, d.assignedPropertyIds.map(Number), "add");
    }
    return { uid: res.member.uid, linked: prep.linked, collection: res.collection, inviteSent: res.inviteSent };
}

async function loadTarget(db: admin.firestore.Firestore, a: Actor, uid: string): Promise<{ member: PmsMember; collection: MemberCollection }> {
  const f = await findMemberDoc(db, uid);
  if (!f || f.member.rootId !== a.rootId) throw new HttpsError("not-found", "Member not found.");
  if (!canManageMember(a, f.member)) throw forbidden();
  return f;
}

export const pmsUpdateMember = onCall({ region: REGION, memory: "256MiB", timeoutSeconds: 60, maxInstances: 10, cors: true },
  async (req): Promise<{ ok: true }> => {
    const db = plotDb();
    const a = await resolveActor(db, req.auth);
    const d = (req.data ?? {}) as { uid?: string; patch?: Record<string, any>; pay?: Partial<StaffPay> };
    if (!d.uid) throw new HttpsError("invalid-argument", "uid required");
    const { member, collection } = await loadTarget(db, a, d.uid);
    const p = d.patch ?? {};
    const patch: Partial<PmsMember> = {};
    let roleAffecting = false;
    if (p.name !== undefined) { const n = String(p.name).trim(); if (n.length < 2) throw new HttpsError("invalid-argument", "name"); patch.name = n; }
    if (p.phone !== undefined) { const ph = checkSafaricomPhone(p.phone); if (!ph.ok) throw new HttpsError("invalid-argument", ph.message); patch.phone = ph.e164; }
    if (p.email !== undefined) { const e = normalizeEmailKey(p.email); if (!e) throw new HttpsError("invalid-argument", "email"); patch.email = e; }
    if (p.scope !== undefined && p.scope !== member.scope) { patch.scope = scopeFor(member.role, p.scope); roleAffecting = true; }
    if (p.officeId !== undefined && p.officeId !== member.officeId) {
      if (a.role !== "owner") throw forbidden();                       // moving a person between offices is an owner decision
      if (!OFFICE_ROLES.includes(member.role)) throw new HttpsError("invalid-argument", "Only agents and office admins belong to an office.");
      const o = (await db.doc(`users/${a.rootId}/offices/${p.officeId}`).get()).data();
      if (!o || o.status !== "active") throw new HttpsError("failed-precondition", "office-required");
      if (member.role === "office_admin") throw new HttpsError("failed-precondition", "admin-required");   // an admin is tied to its office
      patch.officeId = String(p.officeId); roleAffecting = true;
    }
    if (d.pay && a.role !== "owner") throw forbidden();
    const at = nowIso();
    if (roleAffecting) {
      await bumpMember(db, collection, member, patch);
      if (patch.officeId) await startAssign(db, a, member.uid, [], "set").catch(() => undefined);   // old-office assignments are dropped
    } else if (Object.keys(patch).length) await db.doc(`${collection}/${member.uid}`).set({ ...member, ...patch, updatedAt: at });
    // only logins this feature created follow edits; a linked person keeps their own sign-in details
    if (!member.linkedExistingUser && (patch.email || patch.phone || patch.name)) {
      await admin.auth().updateUser(member.uid, { ...(patch.email ? { email: patch.email } : {}), ...(patch.phone ? { phoneNumber: patch.phone } : {}), ...(patch.name ? { displayName: patch.name } : {}) }).catch((e) => console.warn("updateUser", e?.message));
    }
    if (d.pay) {
      const cur = (await db.doc(`users/${a.rootId}/staffPay/${member.uid}`).get()).data() ?? {};
      const merged = validatePay(member.role, { amount: cur.amount, payDay: cur.payDay, costCentre: cur.costCentre, startDate: cur.startDate, endDate: cur.endDate, ...d.pay } as PayInput, false)!;
      await db.doc(`users/${a.rootId}/staffPay/${member.uid}`).set({ memberUid: member.uid, officeId: patch.officeId ?? member.officeId, memberRole: member.role, ...merged, updatedAt: at });
    }
    const au = auditEntry(db, a.rootId, { actor: actorRef(a), officeId: member.officeId, action: "member.update", entity: { kind: "member", id: member.uid }, summary: `Updated ${member.name}: ${[...Object.keys(patch), ...(d.pay ? ["pay"] : [])].join(", ")}` });
    await au.ref.set(au.data);
    return { ok: true };
  });

export const pmsSetMemberStatus = onCall({ region: REGION, memory: "512MiB", timeoutSeconds: 540, maxInstances: 10, cors: true },
  async (req): Promise<{ ok: true }> => {
    const db = plotDb();
    const a = await resolveActor(db, req.auth);
    const d = (req.data ?? {}) as { uid?: string; status?: string };
    if (!d.uid || !["active", "suspended", "removed"].includes(String(d.status))) throw new HttpsError("invalid-argument", "uid and status required");
    const { member, collection } = await loadTarget(db, a, d.uid);
    const status = d.status as "active" | "suspended" | "removed";
    if (member.status === status) return { ok: true };
    if (member.status === "removed") throw new HttpsError("failed-precondition", "Removed members cannot be changed; add the person again.");

    if (status !== "active" && member.role === "office_admin") {   // an office can never be left without an admin
      const office = (await db.doc(`users/${a.rootId}/offices/${member.officeId}`).get()).data();
      if (office && office.status !== "closed" && office.adminUid === member.uid) throw new HttpsError("failed-precondition", "admin-required");
    }
    const at = nowIso();
    if (status === "active") {
      const next = await bumpMember(db, collection, member, { status: "active" });
      void next;
    } else {
      const next: PmsMember = { ...member, status, permVer: member.permVer + 1, updatedAt: at, ...(status === "removed" ? { removedAt: at } : {}) };
      await db.doc(`${collection}/${member.uid}`).set(next);
      await clearClaims(member.uid);   // claims off + tokens revoked: rules and live sessions stop now
      if (status === "removed") {
        await db.doc(`users/${a.rootId}/staffPay/${member.uid}`).set({ endDate: at.slice(0, 10), updatedAt: at }, { merge: true });
        if (member.role === "agent" || member.role === "caretaker") {   // unassign everywhere (resumable fan-out)
          const owned = await db.collection(`users/${a.rootId}/properties`).where("assignedAgentUids", "array-contains", member.uid).get();
          const ownerActor: Actor = { ...a, role: "owner" };   // the removal itself was authorised above; unassigning is part of it
          if (!owned.empty) await startAssign(db, ownerActor, member.uid, [], "set", true).catch((e) => console.error("unassign on removal", e?.message));
        }
        if (!member.linkedExistingUser) await db.doc(`users/${member.nationalId}`).set({ memberOf: admin.firestore.FieldValue.delete(), creationType: "removed-member" }, { merge: true }).catch(() => undefined);
      }
    }
    await db.doc(`users/${a.rootId}`).set({ memberCounts: await recountMembers(db, a.rootId) }, { merge: true });
    const au = auditEntry(db, a.rootId, { actor: actorRef(a), officeId: member.officeId, action: status === "removed" ? "member.remove" : "member.status", entity: { kind: "member", id: member.uid }, summary: `${member.name} ${status}` });
    await au.ref.set(au.data);
    return { ok: true };
  });
