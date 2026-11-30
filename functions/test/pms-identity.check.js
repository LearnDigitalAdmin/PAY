/* PMS multi-user identity rules (contract 9): already-registered, link-existing, owns-pms-account, already-member-elsewhere, masking, rate limit.
 * Run: cd functions && npm run build && node test/pms-identity.check.js */
const assert = require("assert");
const { DB, fakeAuth, lib, ok, done, useDb, rejects, call, ownerAuth, agencyRoot } = require("./pms-util");
const members = lib("pmsMultiUser/members"), ident = lib("pmsMultiUser/identity");
const person = { name: "Jane Doe", phone: "0712345678", email: "jane@example.com", nationalId: "12345678" };
const seed = () => new DB().seed({
  "users/root1": agencyRoot(),
  "users/12345678": { name: "Jane Doe", email: "jane@example.com", phone: "+254712345678", localId: "12345678", tier: "free", type: "free", firebaseAuthUid: "12345678" },   // plain free account from another product
  "users/PAIDOWNER": { name: "Paul Owner", email: "paul@example.com", phone: "+254733000111", localId: "PAIDOWNER", tier: "business", type: "paid", firebaseAuthUid: "PAIDOWNER" },
  "users/MEMBERX": { name: "Mary Else", email: "mary@example.com", phone: "+254744000222", localId: "MEMBERX", tier: "free", type: "free", firebaseAuthUid: "MEMBERX" },
  "pms_agents/MEMBERX": { uid: "MEMBERX", rootId: "otherRoot", role: "agent", officeId: "nbo", status: "active" },
});
const actor = { uid: "owner1", rootId: "root1", role: "owner", officeId: "HO", scope: "account", root: agencyRoot() };
(async () => {
  console.log("identity");
  await ok("a new person (no match anywhere) gets an Auth user whose uid is the National ID", async () => {
    const db = useDb(seed()); const st = fakeAuth();
    const p = await members.prepareIdentity(db, actor, { person: { ...person, nationalId: "99999999", email: "new@example.com", phone: "+254799123456" } });
    assert.deepStrictEqual([p.linked, p.authUid], [false, "99999999"]); assert.ok(p.tempPassword); assert.deepStrictEqual(st.created, ["99999999"]);
  });
  await ok("rule 1: a match with no existingUid -> already-exists / already-registered with MASKED matches", async () => {
    const db = useDb(seed()); fakeAuth();
    const e = await rejects(members.prepareIdentity(db, actor, { person }), "already-exists", "already-registered");
    const m = e.details.matches[0];
    assert.strictEqual(m.uid, "12345678"); assert.ok(!JSON.stringify(m).includes("Doe") && !m.emailMasked.includes("jane@example.com") && !m.phoneMasked.includes("12345"), JSON.stringify(m));
    assert.deepStrictEqual([m.ownsPmsAccount, m.memberOfRootId], [false, null]);
  });
  await ok("a match by e-mail alone and by phone alone is found too", async () => {
    const db = useDb(seed());
    assert.strictEqual((await ident.resolveMatches(db, { email: "JANE@example.com" })).length, 1);
    assert.strictEqual((await ident.resolveMatches(db, { phone: "0712345678" })).length, 1);
    assert.strictEqual((await ident.resolveMatches(db, { nationalId: "00000000" })).length, 0);
  });
  await ok("rule 2: link-existing needs existingUid + confirmLinkExisting:true and creates NO Auth user", async () => {
    const db = useDb(seed()); const st = fakeAuth({ "12345678": { claims: {} } });
    await rejects(members.prepareIdentity(db, actor, { person, existingUid: "12345678" }), "invalid-argument");
    const p = await members.prepareIdentity(db, actor, { person, existingUid: "12345678", confirmLinkExisting: true });
    assert.deepStrictEqual([p.linked, p.authUid], [true, "12345678"]); assert.deepStrictEqual(st.created, []);
  });
  await ok("the admin cannot link someone the server did not match (arbitrary uid)", async () => {
    const db = useDb(seed()); fakeAuth({ MEMBERX: { claims: {} } });
    await rejects(members.prepareIdentity(db, actor, { person, existingUid: "MEMBERX", confirmLinkExisting: true }), "failed-precondition", "link-mismatch");
  });
  await ok("rule 4: a user who owns a PMS account -> owns-pms-account", async () => {
    const db = useDb(seed()); fakeAuth({ PAIDOWNER: { claims: {} } });
    const pp = { name: "Paul Owner", phone: "0733000111", email: "paul@example.com", nationalId: "PAIDOWNER" };
    await rejects(members.prepareIdentity(db, actor, { person: pp, existingUid: "PAIDOWNER", confirmLinkExisting: true }), "failed-precondition", "owns-pms-account");
  });
  await ok("rule 4: a member of another root -> already-member-elsewhere; of THIS root -> already-member", async () => {
    const db = useDb(seed()); fakeAuth({ MEMBERX: { claims: {} } });
    const mp = { name: "Mary Else", phone: "0744000222", email: "mary@example.com", nationalId: "MEMBERX" };
    await rejects(members.prepareIdentity(db, actor, { person: mp, existingUid: "MEMBERX", confirmLinkExisting: true }), "failed-precondition", "already-member-elsewhere");
    await rejects(members.prepareIdentity(db, { ...actor, rootId: "otherRoot" }, { person: mp, existingUid: "MEMBERX", confirmLinkExisting: true }), "already-exists", "already-member");
  });
  await ok("a linked user whose Auth account is missing is refused (no-auth-account)", async () => {
    const db = useDb(seed()); fakeAuth({});
    await rejects(members.prepareIdentity(db, actor, { person, existingUid: "12345678", confirmLinkExisting: true }), "failed-precondition", "no-auth-account");
  });
  await ok("pmsFindExistingUser: masked, owner/manager/office_admin only, 20 per minute", async () => {
    const db = useDb(seed()); fakeAuth();
    const r = await call(ident.pmsFindExistingUser, ownerAuth("root1"), { nationalId: "PAIDOWNER" });
    assert.deepStrictEqual([r.matches.length, r.matches[0].ownsPmsAccount, r.matches[0].kinds[0]], [1, true, "pms_owner"]);
    assert.ok(!JSON.stringify(r).includes("paul@example.com") && !JSON.stringify(r).includes("Paul"));
    db.seed({ "pms_staff/acc1": { uid: "acc1", rootId: "root1", role: "accountant", officeId: "HO", status: "active" } });
    await rejects(call(ident.pmsFindExistingUser, { uid: "acc1", token: { role: "member", agentId: "root1" } }, { email: "a@b.co" }), "permission-denied", "forbidden-role");
    for (let i = 1; i < 20; i++) await call(ident.pmsFindExistingUser, ownerAuth("root1"), { email: "x@y.co" });
    await rejects(call(ident.pmsFindExistingUser, ownerAuth("root1"), { email: "x@y.co" }), "resource-exhausted", "rate-limited");
  });
  done();
})();
