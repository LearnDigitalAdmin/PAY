/* PMS multi-user: offices (atomic, needs an admin, plan + code rules), member creation authority, claim rewrites on role change and removal.
 * Run: cd functions && npm run build && node test/pms-members.check.js */
const assert = require("assert");
const { DB, fakeAuth, lib, ok, done, useDb, rejects, call, ownerAuth, memberAuth, agencyRoot } = require("./pms-util");
const O = lib("pmsMultiUser/offices"), M = lib("pmsMultiUser/members"), C = lib("pmsMultiUser/claims"), A = lib("auth");
const P = (n, nid) => ({ name: n, phone: `0712345${nid.slice(-3)}`, email: `${n.split(" ")[0].toLowerCase()}@example.com`, nationalId: nid });
const pay = { amount: 40000, payDay: 5, costCentre: "office", startDate: "2026-01-01" };
const base = (root = agencyRoot()) => new DB().seed({ "users/root1": root });
(async () => {
  console.log("offices");
  await ok("office-requires-admin: no admin -> failed-precondition admin-required, nothing written", async () => {
    const db = useDb(base()); fakeAuth({ root1: { claims: {} } });
    await rejects(call(O.pmsCreateOffice, ownerAuth("root1"), { name: "Nairobi West", code: "NBW" }), "failed-precondition", "admin-required");
    assert.deepStrictEqual(db.list("users/root1/offices"), []);
  });
  await ok("an office is created atomically with its admin, staffPay and claims", async () => {
    const db = useDb(base()); const st = fakeAuth({ root1: { claims: {} } });
    const r = await call(O.pmsCreateOffice, ownerAuth("root1"), { name: "Nairobi West", code: "nbw", admin: { person: P("Ann Admin", "30000001"), pay } });
    assert.deepStrictEqual(r, { officeId: "nairobi-west", adminUid: "30000001" });
    assert.deepStrictEqual([db.get("users/root1/offices/nairobi-west").adminUid, db.get("users/root1/offices/nairobi-west").code, db.get("users/root1/offices/nairobi-west").paystackMode], ["30000001", "NBW", "ho"]);
    assert.strictEqual(db.get("pms_officers/30000001").officeId, "nairobi-west");
    assert.strictEqual(db.get("users/root1/staffPay/30000001").amount, 40000);
    assert.deepStrictEqual(st.users["30000001"].claims, { role: "member", agentId: "root1", pmsRole: "office_admin", officeId: "nairobi-west", scope: "office", permVer: 1 });
    assert.strictEqual(db.get("users/root1").memberCounts.offices, 1);
  });
  await ok("a failed admin identity (already registered) creates no office and leaves no login behind", async () => {
    const db = useDb(base().seed({ "users/30000002": { name: "Taken", email: "taken@example.com", phone: "+254712345002", localId: "30000002", tier: "free", type: "free" } }));
    const st = fakeAuth({});
    await rejects(call(O.pmsCreateOffice, ownerAuth("root1"), { name: "Mombasa", code: "MSA", admin: { person: P("Taken Person", "30000002"), pay } }), "already-exists", "already-registered");
    assert.deepStrictEqual(db.list("users/root1/offices"), []); assert.deepStrictEqual(st.created, []);
  });
  await ok("office count follows the plan (pro: 1) and the code is unique per root", async () => {
    const db = useDb(base(agencyRoot({ tier: "pro" }))); fakeAuth({ root1: { claims: {} } });
    await call(O.pmsCreateOffice, ownerAuth("root1"), { name: "One", code: "ONE", admin: { person: P("A One", "30000011"), pay } });
    const e = await rejects(call(O.pmsCreateOffice, ownerAuth("root1"), { name: "Two", code: "TWO", admin: { person: P("B Two", "30000012"), pay } }), "resource-exhausted", "plan-limit");
    assert.deepStrictEqual(e.details, { limit: 1, have: 1 });
    useDb(base(agencyRoot({ tier: "enterprise" }))); fakeAuth({ root1: { claims: {} } });
    await call(O.pmsCreateOffice, ownerAuth("root1"), { name: "One", code: "ONE", admin: { person: P("A One", "30000021"), pay } });
    await rejects(call(O.pmsCreateOffice, ownerAuth("root1"), { name: "Another", code: "ONE", admin: { person: P("B Two", "30000022"), pay } }), "already-exists", "office-code-taken");
  });
  await ok("only the owner creates offices, only agency accounts have them, and the id slug is stable", async () => {
    useDb(base().seed({ "pms_officers/30000031": { uid: "30000031", rootId: "root1", role: "office_admin", officeId: "x", status: "active" } })); fakeAuth({});
    await rejects(call(O.pmsCreateOffice, memberAuth("30000031", "root1"), { name: "N", code: "NN", admin: { person: P("A B", "30000032"), pay } }), "permission-denied", "forbidden-role");
    useDb(base(agencyRoot({ accountType: "landlord" }))); fakeAuth({});
    await rejects(call(O.pmsCreateOffice, ownerAuth("root1"), { name: "Nai", code: "NAI", admin: { person: P("A B", "30000033"), pay } }), "failed-precondition", "not-agency");
    assert.strictEqual(O.slugify("Nairobi  West!"), "nairobi-west");
  });
  await ok("pmsConvertToAgency: needs confirmation, plan >= pro, no landlord staff; records hoConfirmedAt/hoAdminUid", async () => {
    let db = useDb(base(agencyRoot({ accountType: "landlord", tier: "business" }))); fakeAuth({});
    await rejects(call(O.pmsConvertToAgency, ownerAuth("root1"), { companyName: "Acme" }), "invalid-argument", "confirm-head-office-admin");
    await rejects(call(O.pmsConvertToAgency, ownerAuth("root1"), { confirmHeadOfficeAdmin: true, companyName: "Acme" }), "resource-exhausted", "plan-limit");
    db = useDb(base(agencyRoot({ accountType: "landlord", tier: "pro" }))).seed({ "pms_staff/m1": { uid: "m1", rootId: "root1", role: "manager", officeId: "HO", status: "active" } });
    await rejects(call(O.pmsConvertToAgency, ownerAuth("root1"), { confirmHeadOfficeAdmin: true, companyName: "Acme" }), "failed-precondition", "remove-landlord-staff-first");
    db = useDb(base(agencyRoot({ accountType: "landlord", tier: "pro" })));
    await call(O.pmsConvertToAgency, ownerAuth("root1"), { confirmHeadOfficeAdmin: true, companyName: "Acme Ltd" });
    const u = db.get("users/root1"); assert.deepStrictEqual([u.accountType, u.company, u.hoAdminUid], ["agency", "Acme Ltd", "root1"]); assert.ok(u.hoConfirmedAt);
  });

  console.log("member authority and plan limits");
  const withOffice = () => base().seed({
    "users/root1/offices/nbo": { id: "nbo", name: "Nbo", code: "NBO", adminUid: "ADMIN1", status: "active", paystackMode: "ho", smsTokenPolicy: "shared" },
    "users/root1/offices/msa": { id: "msa", name: "Msa", code: "MSA", adminUid: "ADMIN2", status: "active", paystackMode: "ho", smsTokenPolicy: "shared" },
    "pms_officers/ADMIN1": { uid: "ADMIN1", rootId: "root1", role: "office_admin", officeId: "nbo", scope: "office", status: "active", name: "Admin One", permVer: 1 },
  });
  await ok("office_admin may add agents to its OWN office only, and nothing else", async () => {
    const db = useDb(withOffice()); fakeAuth({ ADMIN1: { claims: {} }, root1: { claims: {} } });
    const adm = memberAuth("ADMIN1", "root1");
    const r = await call(M.pmsCreateMember, adm, { role: "agent", officeId: "nbo", person: P("Ken Agent", "40000001"), pay, invite: "none" });
    assert.deepStrictEqual([r.uid, r.linked, r.collection], ["40000001", false, "pms_agents"]);
    await rejects(call(M.pmsCreateMember, adm, { role: "agent", officeId: "msa", person: P("Lee Agent", "40000002"), pay, invite: "none" }), "permission-denied", "forbidden-role");
    await rejects(call(M.pmsCreateMember, adm, { role: "accountant", officeId: "HO", person: P("Zed Acc", "40000003"), invite: "none" }), "permission-denied", "forbidden-role");
    await rejects(call(M.pmsCreateMember, adm, { role: "office_admin", officeId: "nbo", person: P("Zed Adm", "40000004"), pay, invite: "none" }), "permission-denied", "forbidden-role");
    assert.strictEqual(db.get("users/40000001").memberOf, "root1");      // the member's own users doc is a plain free account marked as a member
  });
  await ok("agents and office admins need pay; agents need a real office; roles must fit the account type", async () => {
    useDb(withOffice()); fakeAuth({ root1: { claims: {} } });
    await rejects(call(M.pmsCreateMember, ownerAuth("root1"), { role: "agent", officeId: "nbo", person: P("No Pay", "40000011"), invite: "none" }), "invalid-argument", "pay-required");
    await rejects(call(M.pmsCreateMember, ownerAuth("root1"), { role: "agent", officeId: "HO", person: P("No Office", "40000012"), pay, invite: "none" }), "failed-precondition", "office-required");
    await rejects(call(M.pmsCreateMember, ownerAuth("root1"), { role: "caretaker", officeId: "HO", person: P("Care Taker", "40000013"), invite: "none" }), "permission-denied", "forbidden-role");
    const a = await call(M.pmsCreateMember, ownerAuth("root1"), { role: "accountant", officeId: "HO", person: P("Acc Ountant", "40000014"), invite: "none" });
    assert.strictEqual(a.collection, "pms_staff");
  });
  await ok("plan limit on agents: pro allows 10, the 11th is refused with {limit, have}", async () => {
    const db = useDb(withOffice().seed({ "users/root1": agencyRoot({ tier: "pro" }) })); fakeAuth({ root1: { claims: {} } });
    for (let i = 0; i < 10; i++) db.seed({ [`pms_agents/AG${i}`]: { uid: `AG${i}`, rootId: "root1", role: "agent", officeId: "nbo", status: "active" } });
    const e = await rejects(call(M.pmsCreateMember, ownerAuth("root1"), { role: "agent", officeId: "nbo", person: P("Eleven", "40000021"), pay, invite: "none" }), "resource-exhausted", "plan-limit");
    assert.deepStrictEqual(e.details, { limit: 10, have: 10 });
  });
  await ok("a manager adds caretakers on a landlord account (business plan: 3 staff)", async () => {
    const db = useDb(new DB().seed({ "users/root1": agencyRoot({ accountType: "landlord", tier: "business" }), "pms_staff/MGR1": { uid: "MGR1", rootId: "root1", role: "manager", officeId: "HO", scope: "account", status: "active", name: "Mgr" } }));
    fakeAuth({ MGR1: { claims: {} } });
    const mgr = memberAuth("MGR1", "root1");
    const r = await call(M.pmsCreateMember, mgr, { role: "caretaker", officeId: "HO", person: P("Care One", "40000031"), invite: "none" });
    assert.strictEqual(db.get("pms_staff/40000031").scope, "assigned");
    await rejects(call(M.pmsCreateMember, mgr, { role: "manager", officeId: "HO", person: P("Mgr Two", "40000032"), invite: "none" }), "permission-denied", "forbidden-role");
    db.seed({ "pms_staff/C2": { uid: "C2", rootId: "root1", role: "caretaker", officeId: "HO", status: "active" } });   // 1 manager + 2 caretakers = 3 = the limit
    await rejects(call(M.pmsCreateMember, mgr, { role: "caretaker", officeId: "HO", person: P("Care Two", "40000033"), invite: "none" }), "resource-exhausted", "plan-limit");
    assert.ok(r.uid);
  });
  await ok("the server never trusts the request for role: a suspended member is refused everywhere", async () => {
    useDb(withOffice().seed({ "pms_officers/ADMIN1": { uid: "ADMIN1", rootId: "root1", role: "office_admin", officeId: "nbo", scope: "office", status: "suspended" } })); fakeAuth({});
    await rejects(call(M.pmsCreateMember, memberAuth("ADMIN1", "root1"), { role: "agent", officeId: "nbo", person: P("Ken Agent", "40000041"), pay, invite: "none" }), "permission-denied", "forbidden-role");
  });

  console.log("claims");
  await ok("owner claims keep {role:'landlord', agentId} and add pmsRole, officeId, scope, permVer", async () => {
    const db = useDb(new DB().seed({ "users/root1": { type: "paid", tier: "pro" } })); const st = fakeAuth({ root1: { claims: { other: "keep" } } });
    const r = await call(A.agentSyncClaims, { uid: "root1", token: {} }, {});
    assert.deepStrictEqual(r, { agentId: "root1", claimsChanged: true, pmsRole: "owner", permVer: 0 });
    assert.deepStrictEqual(st.users.root1.claims, { other: "keep", role: "landlord", agentId: "root1", pmsRole: "owner", officeId: "HO", scope: "account", permVer: 0 });
    assert.strictEqual((await call(A.agentSyncClaims, { uid: "root1", token: {} }, {})).claimsChanged, false);
    db.seed({ "users/root1": { type: "paid", tier: "pro", permVer: 3 } });
    assert.strictEqual((await call(A.agentSyncClaims, { uid: "root1", token: {} }, {})).permVer, 3);
  });
  await ok("a member signing in gets member claims from the LIVE doc, even though their own users doc is a free account", async () => {
    useDb(new DB().seed({ "users/AG1": { type: "free", tier: "free", memberOf: "root1", creationType: "member" }, "pms_agents/AG1": { uid: "AG1", rootId: "root1", role: "agent", officeId: "nbo", scope: "office", status: "invited", permVer: 4 } }));
    const st = fakeAuth({ AG1: { claims: {} } });
    const r = await call(A.agentSyncClaims, { uid: "AG1", token: {} }, {});
    assert.deepStrictEqual([r.agentId, r.pmsRole, r.permVer], ["root1", "agent", 4]);
    assert.deepStrictEqual(st.users.AG1.claims, { role: "member", agentId: "root1", pmsRole: "agent", officeId: "nbo", scope: "office", permVer: 4 });
  });
  await ok("claim rewrite on role-affecting change: scope change bumps permVer, rewrites claims, revokes tokens", async () => {
    const db = useDb(withOffice().seed({ "pms_agents/AG1": { uid: "AG1", rootId: "root1", role: "agent", officeId: "nbo", scope: "office", status: "active", name: "Ag One", permVer: 1, nationalId: "AG1" } }));
    const st = fakeAuth({ AG1: { claims: { role: "member", agentId: "root1", pmsRole: "agent", officeId: "nbo", scope: "office", permVer: 1 } }, root1: { claims: {} } });
    await call(M.pmsUpdateMember, ownerAuth("root1"), { uid: "AG1", patch: { scope: "assigned" } });
    assert.strictEqual(db.get("pms_agents/AG1").permVer, 2);
    assert.deepStrictEqual([st.users.AG1.claims.scope, st.users.AG1.claims.permVer], ["assigned", 2]); assert.ok(st.revoked.includes("AG1"));
    await call(M.pmsUpdateMember, ownerAuth("root1"), { uid: "AG1", patch: { name: "Ag Renamed" } });   // cosmetic: no bump
    assert.strictEqual(db.get("pms_agents/AG1").permVer, 2);
    await rejects(call(M.pmsUpdateMember, memberAuth("ADMIN1", "root1"), { uid: "AG1", patch: { officeId: "msa" } }), "permission-denied", "forbidden-role");
    await call(M.pmsUpdateMember, ownerAuth("root1"), { uid: "AG1", patch: { officeId: "msa" } });
    assert.deepStrictEqual([st.users.AG1.claims.officeId, st.users.AG1.claims.permVer], ["msa", 3]);
  });
  await ok("removal clears OUR claims only, revokes tokens, ends staffPay and cannot be undone; suspension then reactivation restores claims", async () => {
    const db = useDb(withOffice().seed({ "pms_agents/AG2": { uid: "AG2", rootId: "root1", role: "agent", officeId: "nbo", scope: "office", status: "active", name: "Ag Two", permVer: 1, nationalId: "AG2", linkedExistingUser: true }, "users/root1/staffPay/AG2": { memberUid: "AG2", amount: 1, payDay: 1, costCentre: "office", startDate: "2026-01-01" } }));
    const st = fakeAuth({ AG2: { claims: { role: "member", agentId: "root1", pmsRole: "agent", officeId: "nbo", scope: "office", permVer: 1, keepMe: true } }, root1: { claims: {} } });
    await call(M.pmsSetMemberStatus, ownerAuth("root1"), { uid: "AG2", status: "suspended" });
    assert.deepStrictEqual(st.users.AG2.claims, { keepMe: true }); assert.ok(st.revoked.includes("AG2"));
    await call(M.pmsSetMemberStatus, ownerAuth("root1"), { uid: "AG2", status: "active" });
    assert.strictEqual(st.users.AG2.claims.pmsRole, "agent"); assert.strictEqual(db.get("pms_agents/AG2").permVer, 3);
    await call(M.pmsSetMemberStatus, ownerAuth("root1"), { uid: "AG2", status: "removed" });
    assert.deepStrictEqual(st.users.AG2.claims, { keepMe: true });
    const m = db.get("pms_agents/AG2"); assert.deepStrictEqual([m.status, !!m.removedAt], ["removed", true]); assert.ok(db.get("users/root1/staffPay/AG2").endDate);
    await rejects(call(M.pmsSetMemberStatus, ownerAuth("root1"), { uid: "AG2", status: "active" }), "failed-precondition");
    assert.strictEqual(db.get("users/root1").memberCounts.agents, 0);
  });
  await ok("an office's admin cannot be removed or suspended while it is the office admin (admin-required)", async () => {
    useDb(withOffice()); fakeAuth({ ADMIN1: { claims: {} } });
    await rejects(call(M.pmsSetMemberStatus, ownerAuth("root1"), { uid: "ADMIN1", status: "removed" }), "failed-precondition", "admin-required");
    await rejects(call(M.pmsSetMemberStatus, ownerAuth("root1"), { uid: "ADMIN1", status: "suspended" }), "failed-precondition", "admin-required");
  });
  await ok("pmsRefreshClaims: activates a first-time invite and rewrites claims; a removed member is refused", async () => {
    const db = useDb(new DB().seed({ "users/root1": {}, "pms_agents/AG3": { uid: "AG3", rootId: "root1", role: "agent", officeId: "nbo", scope: "office", status: "invited", permVer: 2 }, "pms_agents/AG4": { uid: "AG4", rootId: "root1", role: "agent", officeId: "nbo", scope: "office", status: "removed", permVer: 2 } }));
    const st = fakeAuth({ AG3: { claims: {} }, AG4: { claims: { pmsRole: "agent", role: "member" } } });
    const S = lib("pmsMultiUser/session");
    assert.deepStrictEqual(await call(S.pmsRefreshClaims, { uid: "AG3", token: {} }, {}), { permVer: 2 });
    assert.strictEqual(db.get("pms_agents/AG3").status, "active"); assert.strictEqual(st.users.AG3.claims.pmsRole, "agent");
    await rejects(call(S.pmsRefreshClaims, { uid: "AG4", token: {} }, {}), "permission-denied", "forbidden-role");
    assert.strictEqual(st.users.AG4.claims.pmsRole, undefined);
  });
  done();
})();
