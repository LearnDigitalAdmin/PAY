/* PMS multi-user scheduler jobs: nag ladder times, salary accrual idempotency, rollup maths, stale invites, registry.
 * Run: cd functions && npm run build && node test/pms-jobs.check.js */
const assert = require("assert");
const { DB, fakeAuth, lib, ok, done, useDb } = require("./pms-util");
const J = lib("pmsMultiUser/jobs"), RU = lib("pmsMultiUser/rollup"), REG = lib("scheduler/registry");
const H = 3600000, T0 = Date.parse("2026-11-10T06:00:00Z");
const conf = (over = {}) => ({ createdAt: new Date(T0).toISOString(), invoiceKey: "7:222:2026-11", nag: { count: 0, lastAt: null, level: 0, escalatedAt: null }, ...over });
const step = (c, hours) => J.nagStep(c, T0 + hours * H);
const kinds = (r) => r.actions.map((a) => `${a.type}:${a.to}${a.id ? ":" + a.id : ""}`);
(async () => {
  console.log("nag ladder (contract 8.4)");
  await ok("+0h: only the persistent in-app notification (for admin and owner)", () => { const r = step(conf(), 0.5); assert.deepStrictEqual(kinds(r), ["notify:both"]); assert.deepStrictEqual([r.nag.level, r.nag.count], [0, 0]); });
  await ok("+4h: SMS to the office admin, once", () => {
    let c = conf(); let r = step(c, 4); assert.deepStrictEqual(kinds(r), ["notify:both", "sms:officeAdmin"]); assert.strictEqual(r.nag.count, 1);
    c = conf({ nag: r.nag }); assert.deepStrictEqual(kinds(step(c, 5)), []); assert.deepStrictEqual(kinds(step(c, 20)), []);
  });
  await ok("just under 4h: nothing but the notification", () => assert.deepStrictEqual(kinds(step(conf(), 3.99)), ["notify:both"]));
  await ok("+24h: escalate to the owner (notification + SMS), level 1", () => {
    let c = conf({ nag: { count: 1, lastAt: new Date(T0 + 4 * H).toISOString(), level: 0, escalatedAt: null } });
    assert.deepStrictEqual(kinds(step(c, 23.9)), []);
    const r = step(c, 24); assert.deepStrictEqual(kinds(r), ["notify:owner:esc", "sms:owner"]); assert.deepStrictEqual([r.nag.level, !!r.nag.escalatedAt, r.nag.count], [1, true, 2]);
    assert.deepStrictEqual(kinds(step(conf({ nag: r.nag }), 30)), []);
  });
  await ok("+72h: level 2, a daily SMS to owner and admin, at most once per 24h", () => {
    let c = conf({ nag: { count: 2, lastAt: new Date(T0 + 24 * H).toISOString(), level: 1, escalatedAt: new Date(T0 + 24 * H).toISOString() } });
    let r = step(c, 72); assert.deepStrictEqual(kinds(r), ["sms:both"]); assert.strictEqual(r.nag.level, 2);
    c = conf({ nag: r.nag }); assert.deepStrictEqual(kinds(step(c, 90)), []); assert.deepStrictEqual(kinds(step(c, 95.9)), []);
    r = step(c, 96); assert.deepStrictEqual(kinds(r), ["sms:both"]); assert.strictEqual(r.nag.count, 4);
  });
  await ok("a job that was down for days catches up in one run (admin SMS, escalation); the daily rung waits for the next hourly run", () => {
    const r = step(conf(), 100);
    assert.deepStrictEqual(kinds(r), ["notify:both", "sms:officeAdmin", "notify:owner:esc", "sms:owner"]);
    assert.strictEqual(r.nag.level, 1);
    assert.deepStrictEqual(kinds(J.nagStep(conf({ nag: r.nag }), T0 + 101 * H)), ["sms:both"]);
  });
  await ok("runConflictNag: sends SMS only to the right person, updates nag, never resolves, is idempotent per rung", async () => {
    const db = useDb(new DB().seed({ "users/root1": { firebaseAuthUid: "OWN" , phone: "+254711000001" }, "users/root1/offices/nbo": { adminUid: "ADM1" }, "pms_officers/ADM1": { uid: "ADM1", rootId: "root1", phone: "+254722000002" },
      "users/root1/syncConflicts/c1": { id: "c1", status: "open", officeId: "nbo", ...conf() } }));
    const sms = []; const hp = lib("hpSms"); const orig = hp.sendHpSms; hp.sendHpSms = async (a) => { sms.push(a.mobile); return { success: true }; };
    try {
      let r = await J.runConflictNag(db, T0 + 5 * H); assert.deepStrictEqual([r.checked, r.changed], [1, 1]);
      assert.deepStrictEqual(sms, ["254722000002"]);                           // office admin only
      assert.ok(db.get("users/root1/notifications/cf_c1_ADM1").persistent && db.get("users/root1/notifications/cf_c1_OWN").persistent);
      r = await J.runConflictNag(db, T0 + 6 * H); assert.strictEqual(r.changed, 0); assert.strictEqual(sms.length, 1);
      await J.runConflictNag(db, T0 + 25 * H); assert.deepStrictEqual(sms.slice(1), ["254711000001"]);   // owner
      assert.ok(db.get("users/root1/notifications/cfx_c1_OWN") && db.get("users/root1/syncConflicts/c1").nag.level === 1 && db.get("users/root1/syncConflicts/c1").status === "open");
    } finally { hp.sendHpSms = orig; }
  });

  console.log("salary accrual");
  const sal = () => new DB().seed({
    "users/root1": {}, "pms_agents/AG1": { uid: "AG1", rootId: "root1", role: "agent", officeId: "nbo", status: "active", name: "Ag One" },
    "pms_staff/ACC1": { uid: "ACC1", rootId: "root1", role: "accountant", officeId: "HO", status: "active", name: "Acc One" },
    "pms_agents/AG2": { uid: "AG2", rootId: "root1", role: "agent", officeId: "nbo", status: "suspended", name: "Ag Susp" },
    "users/root1/staffPay/AG1": { memberUid: "AG1", officeId: "nbo", amount: 30000, payDay: 5, costCentre: "office", startDate: "2026-01-01" },
    "users/root1/staffPay/ACC1": { memberUid: "ACC1", officeId: "HO", amount: 50000, payDay: 28, costCentre: "ho", startDate: "2026-01-01" },
    "users/root1/staffPay/AG2": { memberUid: "AG2", officeId: "nbo", amount: 10000, payDay: 1, costCentre: "office", startDate: "2026-01-01" },
  });
  const on = (d) => Date.parse(`${d}T09:00:00+03:00`);
  await ok("posts on/after payDay as businessExpenses salary:{uid}:{yyyy-mm}, cost centre office or HO; not before payDay; not for suspended members", async () => {
    const db = useDb(sal());
    assert.deepStrictEqual(await J.runSalaryAccrual(db, on("2026-11-04")), { posted: 0 });
    assert.deepStrictEqual(await J.runSalaryAccrual(db, on("2026-11-05")), { posted: 1 });
    const e = db.get("users/root1/businessExpenses/salary:AG1:2026-11");
    assert.deepStrictEqual([e.category, e.amount, e.month, e.officeId, e.costCentre, e.propertyId, e.deleted], ["salary", 30000, "2026-11", "nbo", "office", null, false]);
    await J.runSalaryAccrual(db, on("2026-11-28")); assert.deepStrictEqual([db.get("users/root1/businessExpenses/salary:ACC1:2026-11").officeId, db.get("users/root1/businessExpenses/salary:ACC1:2026-11").costCentre], ["HO", "ho"]);
    assert.ok(!db.get("users/root1/businessExpenses/salary:AG2:2026-11"));
  });
  await ok("idempotent: running again, or on later days, never posts a month twice; the next month posts again", async () => {
    const db = useDb(sal());
    await J.runSalaryAccrual(db, on("2026-11-05")); const before = db.list("users/root1/businessExpenses/").length;
    for (const d of ["2026-11-05", "2026-11-06", "2026-11-20"]) assert.deepStrictEqual(await J.runSalaryAccrual(db, on(d)), { posted: 0 });
    assert.strictEqual(db.list("users/root1/businessExpenses/").length, before);
    assert.strictEqual((await J.runSalaryAccrual(db, on("2026-12-05"))).posted, 1); assert.ok(db.get("users/root1/businessExpenses/salary:AG1:2026-12"));
  });
  await ok("a missed pay day is caught up the next run; an ended or not-yet-started pay is skipped", async () => {
    const db = useDb(sal().seed({ "users/root1/staffPay/ACC1": { memberUid: "ACC1", officeId: "HO", amount: 1, payDay: 28, costCentre: "ho", startDate: "2027-01-01" }, "users/root1/staffPay/AG1": { memberUid: "AG1", officeId: "nbo", amount: 30000, payDay: 5, costCentre: "office", startDate: "2026-01-01", endDate: "2026-10-31" } }));
    assert.deepStrictEqual(await J.runSalaryAccrual(db, on("2026-11-29")), { posted: 0 });
    useDb(sal()); const db2 = useDb(sal()); assert.strictEqual((await J.runSalaryAccrual(db2, on("2026-11-09"))).posted, 1);   // payDay 5 was missed: posted on the 9th
  });

  console.log("rollup maths");
  const input = (o = {}) => ({ period: "2026-11", today: "2026-11-30", isAgency: true, offices: ["nbo", "msa"], agentUids: ["AG1", "AG2"],
    properties: [{ id: 7, officeId: "nbo", assignedAgentUids: ["AG1"], commissionRate: 10, units: 10 }, { id: 8, officeId: "msa", assignedAgentUids: ["AG2"], commissionRate: 5, units: 4 }],
    tenants: [{ propertyId: 7, isActive: true }, { propertyId: 7, isActive: true }, { propertyId: 7, isActive: false }, { propertyId: 8, isActive: true }],
    invoices: [{ id: 1, propertyId: 7, billingMonth: "2026-11", totalAmount: 10000, amountPaid: 10000, dueDate: "2026-11-05", isPaid: true }, { id: 2, propertyId: 7, billingMonth: "2026-11", totalAmount: 10000, amountPaid: 2000, dueDate: "2026-11-05", isPaid: false },
      { id: 3, propertyId: 7, billingMonth: "2026-08", totalAmount: 5000, amountPaid: 0, dueDate: "2026-08-05", isPaid: false }, { id: 4, propertyId: 8, billingMonth: "2026-11", totalAmount: 8000, amountPaid: 8000, dueDate: "2026-11-05", isPaid: true }],
    txns: [{ invoiceId: 1, billingMonth: "2026-11", collectionCost: 25, status: "success" }, { invoiceId: 2, billingMonth: "2026-11", collectionCost: 5, status: "failed" }],
    expenses: [{ uid: "salary:AG1:2026-11", month: "2026-11", amount: 3000, category: "salary", officeId: "nbo" }, { uid: "e1", month: "2026-11", amount: 500, category: "other", propertyId: 7 }, { uid: "e2", month: "2026-10", amount: 999, category: "other", propertyId: 7 }],
    conflicts: [{ officeId: "nbo", propertyId: 7 }], ...o });
  await ok("per office and per agent: invoiced, collected, rate, arrears + ageing, collection cost, commission, salary, expenses, profit, open conflicts", () => {
    const r = RU.computeRollups(input(), "2026-11-30T23:00:00Z"); const nbo = r.offices.find((x) => x.subjectId === "nbo"), ag1 = r.agents.find((x) => x.subjectId === "AG1"), msa = r.offices.find((x) => x.subjectId === "msa");
    assert.deepStrictEqual([nbo.properties, nbo.units, nbo.occupiedUnits, nbo.tenants], [1, 10, 2, 2]);
    assert.deepStrictEqual([nbo.invoiced, nbo.collected, nbo.collectionRate], [20000, 12000, 0.6]);
    assert.deepStrictEqual([nbo.arrears, nbo.arrearsAgeing], [13000, { d0_30: 8000, d31_60: 0, d61_90: 0, d90p: 5000 }]);
    assert.deepStrictEqual([nbo.collectionCost, nbo.commissionNet, nbo.salaryCost, nbo.expenses, nbo.profit, nbo.openConflicts], [25, 1175, 3000, 500, -2325, 1]);   // 10% of 12000 = 1200 - 25
    assert.deepStrictEqual([ag1.invoiced, ag1.collected, ag1.salaryCost, ag1.openConflicts], [20000, 12000, 3000, 1]);
    assert.deepStrictEqual([msa.invoiced, msa.collected, msa.commissionNet, msa.collectionRate], [8000, 8000, 400, 1]);
    assert.strictEqual(r.offices.find((x) => x.subjectId === "HO").invoiced, 0); assert.ok(nbo.generatedAt);
  });
  await ok("last month's expenses are not in this month; a landlord account has no commission; period uses only that month's invoices", () => {
    const r = RU.computeRollups(input({ isAgency: false }), "x"); assert.strictEqual(r.offices.find((x) => x.subjectId === "nbo").commissionNet, 0);
    const prev = RU.computeRollups(input({ period: "2026-10", today: "2026-11-30" }), "x").offices.find((x) => x.subjectId === "nbo");
    assert.deepStrictEqual([prev.invoiced, prev.expenses], [0, 999]);
  });
  await ok("rollupRoot writes users/{root}/rollups/{yyyy-mm}/offices|agents/{id} for both months", async () => {
    const db = useDb(new DB().seed({ "users/root1": { accountType: "agency" }, "users/root1/offices/nbo": { status: "active" }, "pms_agents/AG1": { rootId: "root1", status: "active" },
      "users/root1/properties/7": { officeId: "nbo", assignedAgentUids: ["AG1"], agentCommissionRate: 10 }, "users/root1/properties/7/units/7001": {}, "users/root1/tenants/1": { propertyId: 7, isActive: true },
      "users/root1/invoices/1": { propertyId: 7, billingMonth: "2026-11", totalAmount: 1000, amountPaid: 1000, isPaid: true, dueDate: "2026-11-05" } }));
    await J.rollupRoot(db, "root1", ["2026-11", "2026-10"], Date.parse("2026-11-30T12:00:00Z"));
    assert.deepStrictEqual(db.get("users/root1/rollups/2026-11/offices/nbo").collected, 1000); assert.ok(db.get("users/root1/rollups/2026-10/agents/AG1")); assert.ok(db.get("users/root1/rollups/2026-11"));
    assert.deepStrictEqual(await J.rollupRoots(db), ["root1"]);
  });

  console.log("stale invites and registry");
  await ok("jobPmsStaleInvites flags invites older than 14 days once, and tells the inviter", async () => {
    const db = useDb(new DB().seed({ "users/root1": {}, "pms_agents/OLD": { uid: "OLD", rootId: "root1", status: "invited", name: "Old", officeId: "nbo", createdAt: "2026-10-01T00:00:00Z", invitedBy: { uid: "ADM1", role: "office_admin" } },
      "pms_agents/NEW": { uid: "NEW", rootId: "root1", status: "invited", createdAt: "2026-11-25T00:00:00Z" }, "pms_agents/ACT": { uid: "ACT", rootId: "root1", status: "active", createdAt: "2026-01-01T00:00:00Z" } }));
    assert.deepStrictEqual(await J.runStaleInvites(db, Date.parse("2026-11-29T00:00:00Z")), { marked: 1 });
    assert.ok(db.get("pms_agents/OLD").staleInviteAt); assert.ok(!db.get("pms_agents/NEW").staleInviteAt); assert.strictEqual(db.get("users/root1/notifications/stale_OLD").toUid, "ADM1");
    assert.deepStrictEqual(await J.runStaleInvites(db, Date.parse("2026-11-30T00:00:00Z")), { marked: 0 });
  });
  await ok("the four jobs are registered (PAY, valid cadence), have no legacy scheduler, and match the contract (nag hourly, rollup 02:30)", () => {
    for (const id of ["jobPmsConflictNag", "jobPmsSalaryAccrual", "jobPmsRollup", "jobPmsStaleInvites"]) { const j = REG.jobById(id); assert.ok(j && j.owner === "PAY" && !j.legacy, id); require(require("path").join(__dirname, "..", "lib", "scheduler", "cron")).validateCadence(j.at); }
    assert.deepStrictEqual([REG.jobById("jobPmsConflictNag").at.kind, REG.jobById("jobPmsConflictNag").at.minutes], ["every", 60]);
    assert.deepStrictEqual([REG.jobById("jobPmsRollup").at.expr, REG.jobById("jobPmsRollup").at.tz], ["30 2 * * *", "Africa/Nairobi"]);
    assert.ok(require("fs").readFileSync(require("path").join(__dirname, "..", "..", "docs", "scheduler", "HUB.md"), "utf8").includes("jobPmsRollup"));
  });
  done();
})();
