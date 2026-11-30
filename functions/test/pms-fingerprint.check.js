/* PMS multi-user: fingerprints (contract 8.1) and plan limits (3.2). Run: cd functions && npm run build && node test/pms-fingerprint.check.js */
const assert = require("assert");
const { lib, ok, done, rejects } = require("./pms-util");
const F = lib("pmsMultiUser/fingerprint"), P = lib("pmsMultiUser/plans");
(async () => {
  console.log("fingerprints");
  await ok("contract test vector: sha256 of the exact preimage", () => {
    assert.strictEqual(F.sha256Hex(F.TEST_VECTOR.input), F.TEST_VECTOR.sha256);
    assert.strictEqual(F.fp({ rootId: "111", invoiceKey: "7:222:2026-11", amount: 5000, paymentDate: "2026-11-02", method: "mpesa", reference: "QK12ABC" }), F.TEST_VECTOR.sha256);
  });
  await ok("amount is minor units rounded, an empty reference is an empty string, key order is fixed", () => {
    assert.strictEqual(F.fp({ rootId: "1", invoiceKey: "a", amount: 10.005, paymentDate: "d", method: "m" }), F.sha256Hex("1|a|1001|d|m|"));
    assert.strictEqual(F.fp({ rootId: "1", invoiceKey: "a", amount: 1, paymentDate: "d", method: "m", reference: null }), F.sha256Hex("1|a|100|d|m|"));
  });
  await ok("near fingerprint ignores amount, method and reference; exact one does not", () => {
    const a = { rootId: "1", invoiceKey: "7:2:2026-11", paymentDate: "2026-11-02" };
    assert.strictEqual(F.nfp(a), F.sha256Hex("1|7:2:2026-11|2026-11-02"));
    assert.notStrictEqual(F.fp({ ...a, amount: 100, method: "cash" }), F.fp({ ...a, amount: 101, method: "cash" }));
  });
  await ok("invoice key and its document id", () => { assert.strictEqual(F.makeInvoiceKey(7, 222, "2026-11"), "7:222:2026-11"); assert.strictEqual(F.invoiceKeyDocId("7:222:2026-11"), F.sha256Hex("7:222:2026-11")); });

  console.log("plan limits");
  const M = { free: [0, false, 0, 0, 0], low: [0, false, 0, 0, 0], solo: [0, false, 0, 0, 0], business: [3, false, 0, 0, 0], pro: [10, true, 1, 10, 0], enterprise: [25, true, 3, 50, 2] };
  for (const [tier, [staff, agency, offices, agents, acc]] of Object.entries(M))
    await ok(`${tier}: staff ${staff}, agency ${agency}, offices ${offices}, agents ${agents}, accountants ${acc}`, () => assert.deepStrictEqual(P.limitsFor(tier), { staff, agency, offices, agents, accountants: acc }));
  await ok("an unknown tier is Free", () => assert.deepStrictEqual(P.limitsFor("weird"), P.PLAN_MATRIX.free));
  await ok("custom reads the entitlements, missing fields fall back to enterprise", () => {
    assert.deepStrictEqual(P.limitsFor("custom", { maxStaff: 99, maxOffices: 7 }), { staff: 99, agency: true, offices: 7, agents: 50, accountants: 2 });
    assert.strictEqual(P.limitsFor("custom", { maxStaff: -1 }).staff, 25);
  });
  await ok("adding one more than the limit is refused with plan-limit {limit, have}", async () => {
    P.assertRoomFor("staff", "business", null, { ...P.ZERO_COUNTS, staff: 2 });
    const e = await rejects(Promise.resolve().then(() => P.assertRoomFor("staff", "business", null, { ...P.ZERO_COUNTS, staff: 3 })), "resource-exhausted", "plan-limit");
    assert.deepStrictEqual(e.details, { limit: 3, have: 3 });
    await rejects(Promise.resolve().then(() => P.assertRoomFor("offices", "pro", null, { ...P.ZERO_COUNTS, offices: 1 })), "resource-exhausted", "plan-limit");
    await rejects(Promise.resolve().then(() => P.assertRoomFor("accountants", "pro", null, P.ZERO_COUNTS)), "resource-exhausted", "plan-limit");
    P.assertRoomFor("accountants", "enterprise", null, { ...P.ZERO_COUNTS, accountants: 1 });
  });
  done();
})();
