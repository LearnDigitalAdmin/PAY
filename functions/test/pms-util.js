// Shared bootstrap for the pms-*.check.js files: fake Firestore + fake admin.auth, and plotDb() pointed at the fake.
const path = require("path");
const { DB, fakeAuth } = require("./pms-fake-firestore");
const lib = (p) => require(path.join(__dirname, "..", "lib", p));
const config = lib("mychama/config");
let passed = 0, failed = 0;
const ok = async (name, fn) => { try { await fn(); passed++; console.log("  ✓", name); } catch (e) { failed++; console.error("  ✗", name, "\n", e); } };
const done = () => { console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0); };
const useDb = (db) => { config.plotDb = () => db.use(); return db; };
const rejects = async (p, code, msg) => {
  try { await p; } catch (e) { if (code && e.code !== code) throw new Error(`expected ${code}, got ${e.code}: ${e.message}`); if (msg && e.message !== msg) throw new Error(`expected message "${msg}", got "${e.message}"`); return e; }
  throw new Error(`expected rejection ${code || ""} ${msg || ""}`);
};
const call = (fn, auth, data) => fn.run({ auth, data, rawRequest: {} });
const ownerAuth = (uid = "owner1") => ({ uid, token: { role: "landlord", agentId: uid } });
const memberAuth = (uid, rootId) => ({ uid, token: { role: "member", agentId: rootId } });
const agencyRoot = (extra = {}) => ({ name: "Acme", tier: "enterprise", type: "paid", accountType: "agency", tokens: 50, paymentInfo: { accountId: "ACCT_HO" }, ...extra });
module.exports = { DB, fakeAuth, lib, ok, done, useDb, rejects, call, ownerAuth, memberAuth, agencyRoot };
