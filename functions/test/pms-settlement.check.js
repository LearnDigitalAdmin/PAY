/* PMS multi-user: settlement resolution (contract 10) and setupAccount ownership. Run: cd functions && npm run build && node test/pms-settlement.check.js */
const assert = require("assert");
const { DB, fakeAuth, lib, ok, done, useDb, rejects } = require("./pms-util");
const S = lib("pmsMultiUser/settlement"), SA = lib("pmsMultiUser/setupAuth");
const seed = (rootExtra = {}) => new DB().seed({
  "users/root1": { accountType: "agency", tier: "pro", paymentInfo: { accountId: "ACCT_HO" }, ...rootExtra },
  "users/root1/properties/7": { officeId: "nbo" }, "users/root1/properties/8": { officeId: "HO" }, "users/root1/properties/9": { officeId: "msa" }, "users/root1/properties/10": {},
  "users/root1/offices/nbo": { id: "nbo", status: "active", paystackMode: "own", adminUid: "ADM1", paymentInfo: { accountId: "ACCT_NBO" } },
  "users/root1/offices/msa": { id: "msa", status: "active", paystackMode: "ho", adminUid: "ADM2", paymentInfo: { accountId: "ACCT_MSA" } },
  "users/root1/offices/old": { id: "old", status: "closed", paystackMode: "own", paymentInfo: { accountId: "ACCT_OLD" } },
  "users/root1/properties/11": { officeId: "old" }, "users/root1/offices/own-no-acct": { id: "own-no-acct", status: "active", paystackMode: "own" }, "users/root1/properties/12": { officeId: "own-no-acct" },
  "pms_officers/ADM1": { uid: "ADM1", rootId: "root1", role: "office_admin", officeId: "nbo", scope: "office", status: "active" },
  "pms_officers/ADM2": { uid: "ADM2", rootId: "root1", role: "office_admin", officeId: "msa", scope: "office", status: "active" },
  "pms_agents/AG1": { uid: "AG1", rootId: "root1", role: "agent", officeId: "nbo", scope: "office", status: "active" },
  "users/STRANGER": { type: "paid" }, "agents/OP1": { paymentInfo: {} },
});
(async () => {
  console.log("resolveSettlementAccount");
  await ok("office on its OWN Paystack with an account -> the office", async () => { const db = useDb(seed()); assert.deepStrictEqual(await S.resolveSettlementAccount(db, "root1", 7), { accountId: "ACCT_NBO", source: "office", officeId: "nbo" }); });
  await ok("office on 'ho' mode -> HO (root), even though the office has an account stored", async () => { const db = useDb(seed()); assert.deepStrictEqual(await S.resolveSettlementAccount(db, "root1", 9), { accountId: "ACCT_HO", source: "ho", officeId: "msa" }); });
  await ok("HO property, property with no office, missing property -> HO / root", async () => {
    const db = useDb(seed());
    for (const p of [8, 10, 999, null]) assert.deepStrictEqual([(await S.resolveSettlementAccount(db, "root1", p)).accountId, (await S.resolveSettlementAccount(db, "root1", p)).source, (await S.resolveSettlementAccount(db, "root1", p)).officeId], ["ACCT_HO", "ho", "HO"], String(p));
  });
  await ok("a plain landlord account settles to the landlord", async () => { const db = useDb(seed({ accountType: "landlord" })); assert.strictEqual((await S.resolveSettlementAccount(db, "root1", 8)).source, "landlord"); });
  await ok("a closed office, or 'own' without an account, falls back to the root", async () => {
    const db = useDb(seed());
    assert.strictEqual((await S.resolveSettlementAccount(db, "root1", 11)).accountId, "ACCT_HO");
    assert.strictEqual((await S.resolveSettlementAccount(db, "root1", 12)).accountId, "ACCT_HO");
  });
  await ok("nothing set up anywhere -> no-settlement-account", async () => { const db = useDb(seed({ paymentInfo: null })); await assert.rejects(S.resolveSettlementAccount(db, "root1", 8), /no-settlement-account/); });
  await ok("the caller's already-loaded root doc is used (no second read of users/{root})", async () => { const db = useDb(seed()); assert.strictEqual((await S.resolveSettlementAccount(db, "root1", 8, { accountType: "landlord", paymentInfo: { accountId: "X" } })).accountId, "X"); });

  console.log("setupAccount ownership (the payout-redirection hole)");
  const auth = (uid, token = {}) => ({ uid, token });
  await ok("NEGATIVE: a signed-in stranger cannot set payout details for someone else's account", async () => {
    const db = useDb(seed()); fakeAuth({});
    await rejects(SA.authorizeSetupAccount(db, auth("STRANGER"), { userId: "root1" }), "permission-denied");
    await rejects(SA.authorizeSetupAccount(db, auth("STRANGER", { role: "landlord", agentId: "STRANGER" }), { userId: "root1" }), "permission-denied");
  });
  await ok("POSITIVE: the owner (uid = userId, landlord claim, or firebaseAuthUid) may", async () => {
    const db = useDb(seed().seed({ "users/rootB": { firebaseAuthUid: "authB", type: "paid" } })); fakeAuth({});
    assert.strictEqual(await SA.authorizeSetupAccount(db, auth("root1"), { userId: "root1" }), "owner");
    assert.strictEqual(await SA.authorizeSetupAccount(db, auth("whoever", { role: "landlord", agentId: "root1" }), { userId: "root1" }), "owner");
    assert.strictEqual(await SA.authorizeSetupAccount(db, auth("authB"), { userId: "rootB" }), "owner");
  });
  await ok("NEGATIVE: a team member (any role) is not the owner of the root", async () => {
    const db = useDb(seed()); fakeAuth({});
    for (const uid of ["ADM1", "AG1"]) await rejects(SA.authorizeSetupAccount(db, auth(uid, { role: "member", agentId: "root1" }), { userId: "root1" }), "permission-denied");
  });
  await ok("operator path (pId): only that operator", async () => {
    const db = useDb(seed()); fakeAuth({});
    assert.strictEqual(await SA.authorizeSetupAccount(db, auth("OP1"), { userId: "OP1", pId: "x" }), "operator");
    await rejects(SA.authorizeSetupAccount(db, auth("STRANGER"), { userId: "OP1", pId: "x" }), "permission-denied");
  });
  await ok("office path: needs paystackMode 'own'; then the office admin of THAT office or the owner", async () => {
    const db = useDb(seed()); fakeAuth({});
    const adm = auth("ADM1", { role: "member", agentId: "root1" });
    assert.strictEqual(await SA.authorizeSetupAccount(db, adm, { userId: "root1", officeId: "nbo" }), "office");
    assert.strictEqual(await SA.authorizeSetupAccount(db, auth("root1"), { userId: "root1", officeId: "nbo" }), "office");
    await rejects(SA.authorizeSetupAccount(db, auth("ADM2", { role: "member", agentId: "root1" }), { userId: "root1", officeId: "nbo" }), "permission-denied");   // admin of another office
    await rejects(SA.authorizeSetupAccount(db, auth("AG1", { role: "member", agentId: "root1" }), { userId: "root1", officeId: "nbo" }), "permission-denied");   // an agent
    await rejects(SA.authorizeSetupAccount(db, auth("STRANGER"), { userId: "root1", officeId: "nbo" }), "permission-denied");
    await rejects(SA.authorizeSetupAccount(db, auth("ADM2", { role: "member", agentId: "root1" }), { userId: "root1", officeId: "msa" }), "failed-precondition", "paystack-mode-not-own");
    await rejects(SA.authorizeSetupAccount(db, auth("root1"), { userId: "root1", officeId: "nope" }), "not-found", "office-required");
  });
  await ok("the real setupAccount calls the authorization BEFORE any Paystack request and writes an office's account to the office only", () => {
    const t = require("fs").readFileSync(require("path").join(__dirname, "..", "src", "index.ts"), "utf8");
    const fn = t.slice(t.indexOf("export const setupAccount"), t.indexOf("export const setupAccount") + 20000);
    assert.ok(fn.indexOf("authorizeSetupAccount(") > 0 && fn.indexOf("authorizeSetupAccount(") < fn.indexOf("getPaystackBanks("), "authorize first");
    assert.ok(fn.indexOf("authorizeSetupAccount(") < fn.indexOf("axios.post"), "authorize before the subaccount call");
    const office = fn.slice(fn.indexOf('setupKind === "office"'), fn.indexOf("if (pId) {"));
    assert.ok(/offices\/\$\{String\(officeId\)\}`\)\.update\(\{\s*paymentInfo/.test(office) && !/collection\("users"\)/.test(office), "office branch writes offices/{id}.paymentInfo only");
  });
  done();
})();
