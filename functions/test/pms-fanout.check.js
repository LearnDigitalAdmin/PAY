/* PMS multi-user: ID leases (concurrency, counters migration), property fan-outs (scope, idempotency, resumability).
 * Run: cd functions && npm run build && node test/pms-fanout.check.js */
const assert = require("assert");
const { DB, fakeAuth, lib, ok, done, useDb, rejects, call, ownerAuth, memberAuth, agencyRoot } = require("./pms-util");
const L = lib("pmsMultiUser/leases"), F = lib("pmsMultiUser/fanout");
const actor = (role, uid, officeId = "HO") => ({ uid, rootId: "root1", role, officeId, scope: "account", root: agencyRoot() });
const seed = () => new DB().seed({
  "users/root1": agencyRoot(),
  "users/root1/offices/nbo": { id: "nbo", status: "active", adminUid: "ADM1" }, "users/root1/offices/msa": { id: "msa", status: "active", adminUid: "ADM2" },
  "pms_officers/ADM1": { uid: "ADM1", rootId: "root1", role: "office_admin", officeId: "nbo", status: "active" },
  "pms_agents/AG1": { uid: "AG1", rootId: "root1", role: "agent", officeId: "nbo", scope: "assigned", status: "active", name: "Ag1" },
  "pms_agents/AG9": { uid: "AG9", rootId: "root1", role: "agent", officeId: "msa", scope: "assigned", status: "active", name: "Ag9" },
  "pms_staff/CT1": { uid: "CT1", rootId: "root1", role: "caretaker", officeId: "HO", scope: "assigned", status: "active" },
  "users/root1/properties/7": { officeId: "nbo", assignedAgentUids: [] }, "users/root1/properties/8": { officeId: "nbo", assignedAgentUids: [] }, "users/root1/properties/9": { officeId: "msa", assignedAgentUids: [] },
  "users/root1/properties/7/units/7001": { propertyId: 7 }, "users/root1/properties/7/units/7002": { propertyId: 7 },
  "users/root1/tenants/11111": { propertyId: 7 }, "users/root1/tenants/11112": { propertyId: 8 },
  "users/root1/invoices/1111111": { propertyId: 7 }, "users/root1/invoices/1111112": { propertyId: 8 },
  "users/root1/invoices/1111111/payments/PAY1": { propertyId: 7 }, "users/root1/transcripts/7_2026-11": { propertyId: 7 }, "users/root1/businessExpenses/e1": { propertyId: 7 }, "users/root1/externalIncomes/i1": { propertyId: 7 },
});
const scoped = (db, uids, office, props = [7]) => {
  const paths = ["users/root1/properties/7", "users/root1/properties/7/units/7001", "users/root1/properties/7/units/7002", "users/root1/tenants/11111", "users/root1/invoices/1111111", "users/root1/invoices/1111111/payments/PAY1", "users/root1/transcripts/7_2026-11", "users/root1/businessExpenses/e1", "users/root1/externalIncomes/i1"];
  return paths.every((p) => { const d = db.get(p); return d.officeId === office && JSON.stringify(d.assignedAgentUids) === JSON.stringify(uids); });
};
(async () => {
  console.log("ID leases");
  await ok("20 concurrent leases never overlap and leave the counter after the last block (contract 7 block sizes)", async () => {
    const db = useDb(new DB().seed({ "users/root1": {} }));
    const got = await Promise.all(Array.from({ length: 20 }, (_, i) => L.leaseIds(db, "root1", "property", undefined, `u${i}`)));
    const all = got.map((g) => [g.from, g.to]).sort((a, b) => a[0] - b[0]);
    for (let i = 0; i < all.length; i++) { assert.strictEqual(all[i][1] - all[i][0] + 1, 20); if (i) assert.strictEqual(all[i][0], all[i - 1][1] + 1); }
    assert.deepStrictEqual([all[0][0], db.get("users/root1/idCounters/property").next, db.list("users/root1/idLeases/").length], [111, 111 + 400, 20]);
  });
  await ok("block sizes per kind, count honoured and clamped, never below the legacy range start", async () => {
    const db = useDb(new DB().seed({ "users/root1": {} }));
    assert.deepStrictEqual(await L.leaseIds(db, "root1", "unit", undefined, "u"), { from: 111001, to: 111100 });
    assert.deepStrictEqual(await L.leaseIds(db, "root1", "tenant", undefined, "u"), { from: 11111, to: 11210 });
    assert.deepStrictEqual(await L.leaseIds(db, "root1", "invoice", undefined, "u"), { from: 1111111, to: 1111310 });
    assert.deepStrictEqual(await L.leaseIds(db, "root1", "tenant", 5, "u"), { from: 11211, to: 11215 });
    assert.strictEqual((await L.leaseIds(db, "root1", "tenant", 99999, "u")).to - 11216 + 1, 500);
    db.seed({ "users/root1/idCounters/property": { next: 5 } }); assert.strictEqual((await L.leaseIds(db, "root1", "property", 1, "u")).from, 111);
  });
  await ok("pmsLeaseIds: kind validated; caretaker/accountant refused; an agent may lease invoice ids but not property ids; tenant ids are never leased", async () => {
    useDb(seed()); fakeAuth({});
    assert.strictEqual((await call(L.pmsLeaseIds, ownerAuth("root1"), { kind: "property" })).from, 111);
    await rejects(call(L.pmsLeaseIds, ownerAuth("root1"), { kind: "bogus" }), "invalid-argument");
    assert.ok((await call(L.pmsLeaseIds, memberAuth("AG1", "root1"), { kind: "invoice" })).from);
    await rejects(call(L.pmsLeaseIds, memberAuth("AG1", "root1"), { kind: "property" }), "permission-denied");
    await rejects(call(L.pmsLeaseIds, memberAuth("CT1", "root1"), { kind: "tenant" }), "failed-precondition");
  });
  await ok("pmsInitCounters: max existing cloud id + 1 (units under properties), at least the range start, idempotent, never lowers", async () => {
    const db = useDb(seed().seed({ "users/root1/properties/11200": {}, "users/root1/properties/11200/units/11200005": {}, "users/root1/tenants/500": {} })); fakeAuth({});
    await call(L.pmsInitCounters, ownerAuth("root1"), {});
    const c = (k) => db.get(`users/root1/idCounters/${k}`).next;
    assert.deepStrictEqual([c("property"), c("unit"), c("invoice")], [11201, 11200006, 1111113]);
    db.seed({ "users/root1/idCounters/property": { next: 20000 } }); await call(L.pmsInitCounters, ownerAuth("root1"), {}); await call(L.pmsInitCounters, ownerAuth("root1"), {});
    assert.deepStrictEqual([c("property"), c("invoice")], [20000, 1111113]);
    await rejects(call(L.pmsInitCounters, memberAuth("ADM1", "root1"), {}), "permission-denied");
  });
  await ok("invoice number: INV-{office.code}-{yyyymm}-{seq} on accounts with offices, unchanged format otherwise", () => { assert.strictEqual(L.invoiceNumber("NBO", "2026-11", 1111120), "INV-NBO-202611-1111120"); assert.strictEqual(L.invoiceNumber(null, "2026-11", 5), "INV-202611-5"); });

  console.log("fan-outs");
  await ok("assign add: the property and everything tied to it (units, tenants, invoices, payments, transcripts, expenses, incomes) get the agent; other properties do not", async () => {
    const db = useDb(seed()); const id = await F.startAssign(db, actor("owner", "root1"), "AG1", [7], "add");
    assert.ok(scoped(db, ["AG1"], "nbo")); assert.deepStrictEqual(db.get("users/root1/tenants/11112").assignedAgentUids, undefined); assert.deepStrictEqual(db.get("users/root1/properties/8").assignedAgentUids, []);
    const f = db.get(`users/root1/fanouts/${id}`); assert.deepStrictEqual([f.status, f.kind, f.memberUid, f.actor.uid], ["done", "assign", "AG1", "root1"]); assert.strictEqual(db.list("pmsFanoutQueue/").length, 0);
  });
  await ok("idempotent: running the same assignment again changes nothing and never duplicates the uid", async () => {
    const db = useDb(seed()); await F.startAssign(db, actor("owner", "root1"), "AG1", [7], "add"); const snap = JSON.stringify(db.list("users/root1/").map((p) => [p, db.get(p)]).filter(([p]) => !p.includes("/fanouts/") && !p.includes("/audit/")));
    await F.startAssign(db, actor("owner", "root1"), "AG1", [7], "add");
    assert.strictEqual(JSON.stringify(db.list("users/root1/").map((p) => [p, db.get(p)]).filter(([p]) => !p.includes("/fanouts/") && !p.includes("/audit/"))).replace(/"(updatedAt|lastModified)":"[^"]+"/g, ""), snap.replace(/"(updatedAt|lastModified)":"[^"]+"/g, ""));
  });
  await ok("set replaces the member's whole set (others removed); remove takes one away; two members coexist", async () => {
    const db = useDb(seed());
    await F.startAssign(db, actor("owner", "root1"), "AG1", [7, 8], "add"); await F.startAssign(db, actor("owner", "root1"), "CT1", [7], "add");
    assert.deepStrictEqual(db.get("users/root1/tenants/11111").assignedAgentUids, ["AG1", "CT1"]);
    await F.startAssign(db, actor("owner", "root1"), "AG1", [8], "set"); assert.deepStrictEqual([db.get("users/root1/properties/7").assignedAgentUids, db.get("users/root1/properties/8").assignedAgentUids], [["CT1"], ["AG1"]]);
    await F.startAssign(db, actor("owner", "root1"), "AG1", [8], "remove"); assert.deepStrictEqual(db.get("users/root1/tenants/11112").assignedAgentUids, []);
  });
  await ok("RESUMABLE: out of time after the property step, the next call finishes from the cursor", async () => {
    const db = useDb(seed()); const a = actor("owner", "root1");
    const f0 = await F.startAssign.call(null, db, a, "AG1", [7], "add").then(() => null);   // warm path
    const db2 = useDb(seed());
    // create the fan-out but give it no time: only the property doc is written, status stays running
    const hash = require("crypto"); void hash; void f0;
    const origNow = Date.now; let jumped = false;
    const wrap = db2.batch.bind(db2); db2.batch = () => { const b = wrap(); const c = b.commit; b.commit = async () => { await c(); if (!jumped) { jumped = true; Date.now = () => origNow() + 3600000; } }; return b; };
    try { await F.startAssign(db2, a, "AG1", [7], "add"); } finally { Date.now = origNow; }
    const [qid] = db2.list("users/root1/fanouts/"); let f = db2.get(qid);
    assert.strictEqual(f.status, "running"); assert.ok(db2.get("pmsFanoutQueue/root1__" + f.id)); assert.strictEqual(db2.get("users/root1/properties/7").assignedAgentUids[0], "AG1"); assert.ok(!scoped(db2, ["AG1"], "nbo"), "not finished yet");
    delete db2.batch;
    const again = await F.startAssign(db2, a, "AG1", [7], "add");                    // same arguments: resumes the running fan-out, no second one
    assert.strictEqual(again, f.id); assert.strictEqual(db2.list("users/root1/fanouts/").length, 1);
    f = db2.get(qid); assert.strictEqual(f.status, "done"); assert.ok(scoped(db2, ["AG1"], "nbo"));
  });
  await ok("a stalled fan-out is picked up by the hourly resume (stale > 10 min), a fresh one is left alone", async () => {
    const db = useDb(seed()); const a = actor("owner", "root1"); const origNow = Date.now; let jumped = false;
    const wrap = db.batch.bind(db); db.batch = () => { const b = wrap(); const c = b.commit; b.commit = async () => { await c(); if (!jumped) { jumped = true; Date.now = () => origNow() + 3600000; } }; return b; };
    try { await F.startAssign(db, a, "AG1", [7], "add"); } finally { Date.now = origNow; } delete db.batch;
    assert.strictEqual(await F.resumeStalledFanouts(db), 0);                          // updated just now
    const q = db.list("pmsFanoutQueue/")[0]; db.seed({ [q]: { ...db.get(q), updatedAt: new Date(Date.now() - 3600000).toISOString() } });
    assert.strictEqual(await F.resumeStalledFanouts(db), 1); assert.ok(scoped(db, ["AG1"], "nbo")); assert.strictEqual(db.list("pmsFanoutQueue/").length, 0);
  });
  await ok("more than one batch: 450 tenants are all updated (400 per batch)", async () => {
    const db = useDb(seed()); const m = {}; for (let i = 0; i < 450; i++) m[`users/root1/tenants/${20000 + i}`] = { propertyId: 7 }; db.seed(m);
    await F.startAssign(db, actor("owner", "root1"), "AG1", [7], "add");
    assert.ok(Array.from({ length: 450 }, (_, i) => db.get(`users/root1/tenants/${20000 + i}`)).every((t) => t.assignedAgentUids[0] === "AG1"));
  });
  await ok("authority: office_admin assigns only agents of its own office on its own properties; manager only caretakers; others never", async () => {
    const db = useDb(seed());
    await F.startAssign(db, actor("office_admin", "ADM1", "nbo"), "AG1", [7], "add");
    await rejects(F.startAssign(db, actor("office_admin", "ADM1", "nbo"), "AG9", [7], "add"), "failed-precondition", "office-mismatch");     // agent of another office
    await rejects(F.startAssign(db, actor("office_admin", "ADM1", "nbo"), "AG9", [9], "add"), "permission-denied");                           // property of another office
    await rejects(F.startAssign(db, actor("office_admin", "ADM1", "nbo"), "CT1", [7], "add"), "permission-denied");
    await rejects(F.startAssign(db, actor("manager", "M1"), "AG1", [7], "add"), "permission-denied");
    await rejects(F.startAssign(db, actor("agent", "AG1", "nbo"), "AG1", [7], "add"), "permission-denied");
    await rejects(F.startAssign(db, actor("owner", "root1"), "ADM1", [7], "add"), "invalid-argument");                                       // admins are not assigned
    await rejects(F.startAssign(db, actor("owner", "root1"), "NOBODY", [7], "add"), "not-found");
    await rejects(F.startAssign(db, actor("owner", "root1"), "AG1", [999], "add"), "not-found");
  });
  await ok("move: owner only; the property and its children change office; agents of the OLD office lose access, caretakers keep it", async () => {
    const db = useDb(seed()); await F.startAssign(db, actor("owner", "root1"), "AG1", [7], "add"); await F.startAssign(db, actor("owner", "root1"), "CT1", [7], "add");
    await rejects(F.startMove(db, actor("office_admin", "ADM1", "nbo"), 7, "msa"), "permission-denied");
    await rejects(F.startMove(db, actor("owner", "root1"), 7, "nowhere"), "not-found");
    await F.startMove(db, actor("owner", "root1"), 7, "msa");
    assert.ok(scoped(db, ["CT1"], "msa")); await F.startMove(db, actor("owner", "root1"), 7, "msa");   // re-run: no change
    assert.ok(scoped(db, ["CT1"], "msa")); assert.strictEqual(db.get("users/root1/properties/8").officeId, "nbo");
    await F.startMove(db, actor("owner", "root1"), 7, "HO"); assert.ok(scoped(db, ["CT1"], "HO"));
  });
  await ok("callables: pmsAssignProperties / pmsMoveProperty return the fanoutId and enforce the same authority", async () => {
    const db = useDb(seed()); fakeAuth({});
    const r = await call(F.pmsAssignProperties, memberAuth("ADM1", "root1"), { memberUid: "AG1", propertyIds: [7], mode: "add" }); assert.ok(r.fanoutId && db.get(`users/root1/fanouts/${r.fanoutId}`).status === "done");
    await rejects(call(F.pmsAssignProperties, memberAuth("AG1", "root1"), { memberUid: "AG1", propertyIds: [7], mode: "add" }), "permission-denied");
    await rejects(call(F.pmsAssignProperties, ownerAuth("root1"), { memberUid: "AG1" }), "invalid-argument");
    assert.ok((await call(F.pmsMoveProperty, ownerAuth("root1"), { propertyId: 8, toOfficeId: "msa" })).fanoutId); assert.strictEqual(db.get("users/root1/tenants/11112").officeId, "msa");
  });
  await ok("removing a member unassigns them everywhere", async () => {
    const db = useDb(seed()); fakeAuth({ AG1: { claims: {} } }); const M = lib("pmsMultiUser/members");
    await F.startAssign(db, actor("owner", "root1"), "AG1", [7, 8], "add");
    await call(M.pmsSetMemberStatus, ownerAuth("root1"), { uid: "AG1", status: "removed" });
    assert.deepStrictEqual([db.get("users/root1/properties/7").assignedAgentUids, db.get("users/root1/properties/8").assignedAgentUids, db.get("users/root1/tenants/11111").assignedAgentUids], [[], [], []]);
  });
  done();
})();
