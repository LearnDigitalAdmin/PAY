// Contract v1.0.1-1.0.3 compatibility with the PMS app + rules (AI1): fields the client and the Firestore rules rely on.
const assert = require("assert");
const { computeRollups } = require("../lib/pmsMultiUser/rollup.js");
let passed = 0, failed = 0;
const t = (n, f) => { try { f(); passed++; } catch (e) { failed++; console.error("FAIL", n, e.message); } };
const base = { period: "2026-11", today: "2026-11-20", tenants: [], invoices: [], txns: [], expenses: [], conflicts: [], isAgency: true };

t("agent rollups carry the agent's office (contract 16.4)", () => {
  const r = computeRollups({ ...base, offices: ["nbi"], agentUids: ["AG1", "AG2"], agentOffice: { AG1: "nbi", AG2: "HO" }, properties: [] }, "t");
  assert.strictEqual(r.agents.find((a) => a.subjectId === "AG1").officeId, "nbi");
  assert.strictEqual(r.agents.find((a) => a.subjectId === "AG2").officeId, "HO");
});
t("office rollups do not need officeId; agent without a known office is left unstamped (never invented)", () => {
  const r = computeRollups({ ...base, offices: ["nbi"], agentUids: ["AG9"], properties: [] }, "t");
  assert.strictEqual(r.agents[0].officeId, undefined);
  assert.ok(r.offices.every((o) => o.officeId === undefined));
});
const fs = require("fs"), path = require("path");
const src = (f) => fs.readFileSync(path.join(__dirname, "../src/pmsMultiUser", f), "utf8");
t("multiUser flag is set on member create, office create and agency conversion (16.1)", () => {
  assert.ok(/multiUser: true/.test(src("members.ts")));
  assert.ok((src("offices.ts").match(/multiUser: true/g) || []).length >= 3);
});
t("staffPay docs are stamped with memberRole on create, update and office-admin create (16.3)", () => {
  assert.ok((src("members.ts").match(/memberRole/g) || []).length >= 2);
  assert.ok(/memberRole: "office_admin"/.test(src("offices.ts")));
});
t("payment gate key/near docs carry source, method and paymentDate (16.9)", () => {
  const g = src("gate.ts");
  assert.ok(/const meta = \{ source: i\.source, method: pay\.method, paymentDate: pay\.paymentDate \}/.test(g));
  assert.ok(/\.\.\.meta \}/.test(g));
});
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
