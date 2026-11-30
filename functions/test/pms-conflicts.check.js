/* PMS multi-user money gate (contract 8.2/8.3): dedupe, conflict, overpay, Paystack vs manual, and all four resolutions.
 * Run: cd functions && npm run build && node test/pms-conflicts.check.js */
const assert = require("assert");
const { DB, fakeAuth, lib, ok, done, useDb, rejects } = require("./pms-util");
const G = lib("pmsMultiUser/gate"), R = lib("pmsMultiUser/conflicts"), PR = lib("pmsMultiUser/paystackRent"), J = lib("pmsMultiUser/jobs");
const root = { accountType: "agency", tier: "pro" };
const today = J.nairobi().date;
const seed = () => new DB().seed({
  "users/root1": root, "users/root1/offices/nbo": { id: "nbo", status: "active", adminUid: "ADM1" },
  "users/root1/properties/7": { officeId: "nbo", assignedAgentUids: ["AG1"] },
  "users/root1/invoices/5001": { id: 5001, propertyId: 7, tenantId: 222, billingMonth: "2026-11", totalAmount: 10000, amountPaid: 0, arrears: 10000, isPaid: false },
  "pms_officers/ADM1": { uid: "ADM1", rootId: "root1", role: "office_admin", officeId: "nbo", scope: "office", status: "active" },
});
const agent = { uid: "AG1", role: "agent", officeId: "nbo" }, agent2 = { uid: "AG2", role: "agent", officeId: "nbo" };
const pay = (o = {}) => ({ rootId: "root1", invoiceId: 5001, propertyId: 7, tenantId: 222, billingMonth: "2026-11", amount: 4000, paymentDate: today, method: "mpesa", reference: "QK1", source: "manual", actor: agent, officeId: "nbo", ...o });
const owner = { uid: "root1", rootId: "root1", role: "owner", officeId: "HO", scope: "account", root };
const adm = { uid: "ADM1", rootId: "root1", role: "office_admin", officeId: "nbo", scope: "office", root };
const payments = (db) => db.list("users/root1/invoices/5001/payments/").map((p) => ({ path: p, ...db.get(p) }));
const applied = (db) => payments(db).filter((p) => p.status === "applied");
const paid = (db) => db.get("users/root1/invoices/5001").amountPaid;
const mkConflict = async (db, over = {}) => { await G.applyPayment(db, root, pay({ uid: "P1" })); return G.applyPayment(db, root, pay({ amount: 3500, reference: "QK2", actor: agent2, uid: "P2", ...over })); };

(async () => {
  console.log("gate");
  await ok("clean write: payment + paymentKeys + paymentNear, invoice credited, audited", async () => {
    const db = useDb(seed()); const r = await G.applyPayment(db, root, pay({ uid: "P1" }));
    assert.deepStrictEqual([r.result, r.overpay], ["applied", false]);
    const p = db.get("users/root1/invoices/5001/payments/P1");
    assert.deepStrictEqual([p.status, p.amount, p.invoiceKey, p.officeId, p.assignedAgentUids, p.createdBy.role], ["applied", 4000, "7:222:2026-11", "nbo", [], "agent"]);
    assert.strictEqual(db.get(`users/root1/paymentKeys/${p.fp}`).paymentUid, "P1"); assert.strictEqual(db.get(`users/root1/paymentNear/${p.nfp}`).fp, p.fp);
    assert.deepStrictEqual([paid(db), db.get("users/root1/invoices/5001").arrears], [4000, 6000]);
    assert.ok(db.list("users/root1/audit/").some((a) => db.get(a).action === "payment.record"));
  });
  await ok("exact duplicate is DROPPED silently and audited as payment.dedupe", async () => {
    const db = useDb(seed()); await G.applyPayment(db, root, pay({ uid: "P1" }));
    const r = await G.applyPayment(db, root, pay({ uid: "P9" }));
    assert.deepStrictEqual([r.result, r.paymentUid], ["duplicate", "P1"]); assert.strictEqual(payments(db).length, 1); assert.strictEqual(paid(db), 4000);
    assert.ok(db.list("users/root1/audit/").some((a) => db.get(a).action === "payment.dedupe"));
  });
  await ok("same invoice + same day, different amount/ref -> payment_amount conflict, second HELD, first flagged", async () => {
    const db = useDb(seed()); const r = await mkConflict(db);
    assert.strictEqual(r.result, "conflict"); assert.strictEqual(payments(db).length, 1); assert.strictEqual(paid(db), 4000);
    const c = db.get(`users/root1/syncConflicts/${r.conflictId}`);
    assert.deepStrictEqual([c.kind, c.status, c.officeId, c.first.payload.uid, c.second.payload.uid, c.second.amount], ["payment_amount", "open", "nbo", "P1", "P2", 3500]);
    assert.deepStrictEqual([c.nag.level, c.nag.count], [0, 0]);
    assert.strictEqual(db.get("users/root1/invoices/5001/payments/P1").hasOpenConflict, true); assert.strictEqual(db.get("users/root1/invoices/5001").hasOpenConflict, true);
    const ns = db.list("users/root1/notifications/").map((p) => db.get(p)); assert.deepStrictEqual(ns.map((n) => n.toUid).sort(), ["ADM1", "root1"]); assert.ok(ns.every((n) => n.persistent && n.kind === "conflict"));
    assert.strictEqual((await G.applyPayment(db, root, pay({ amount: 3500, reference: "QK2", actor: agent2, uid: "P2b" }))).result, "conflict"); assert.strictEqual(db.list("users/root1/syncConflicts/").length, 1);   // re-flush: no second conflict
  });
  await ok("overpay: the payment that crosses the total stays applied but opens an overpay conflict", async () => {
    const db = useDb(seed()); await G.applyPayment(db, root, pay({ uid: "P1", amount: 9000 }));
    const r = await G.applyPayment(db, root, pay({ uid: "P2", amount: 2000, paymentDate: "2026-11-20", reference: "QK3" }));
    assert.deepStrictEqual([r.result, r.overpay], ["applied", true]);
    const c = db.get(`users/root1/syncConflicts/${r.conflictId}`); assert.deepStrictEqual([c.kind, c.first.amount, c.second.amount], ["overpay", 10000, 2000]);
    assert.strictEqual(db.get("users/root1/invoices/5001/payments/P2").hasOpenConflict, true);
  });
  console.log("Paystack");
  await ok("Paystack success writes ps_{ref} + near key + payment (source paystack, actor.role paystack); a webhook replay is a duplicate", async () => {
    const db = useDb(seed()); assert.strictEqual(await PR.gatePaystackRent(db, "root1", "5001", "REF1", 4000, "mpesa"), "applied");
    const p = db.get("users/root1/invoices/5001/payments/ps_REF1");
    assert.deepStrictEqual([p.source, p.createdBy.role, p.officeId, p.reference, p.status], ["paystack", "paystack", "nbo", "REF1", "applied"]);
    assert.ok(db.get("users/root1/paymentKeys/ps_REF1")); assert.ok(db.get(`users/root1/paymentNear/${p.nfp}`));
    assert.strictEqual(await PR.gatePaystackRent(db, "root1", "5001", "REF1", 4000, "mpesa"), "duplicate"); assert.strictEqual(payments(db).length, 1);
  });
  await ok("a colliding manual entry yields paystack_vs_manual (manual held); invoice is NOT double counted", async () => {
    const db = useDb(seed()); await PR.gatePaystackRent(db, "root1", "5001", "REF1", 4000, "mpesa");
    const r = await G.applyPayment(db, root, pay({ amount: 4000, method: "cash", reference: undefined, uid: "M1" }));
    assert.strictEqual(r.result, "conflict"); assert.strictEqual(db.get(`users/root1/syncConflicts/${r.conflictId}`).kind, "paystack_vs_manual"); assert.strictEqual(applied(db).length, 1);
  });
  await ok("Paystack arriving AFTER a manual entry is held (the invoice is not credited twice) and the caller is told", async () => {
    const db = useDb(seed()); await G.applyPayment(db, root, pay({ uid: "M1", amount: 4000, method: "cash", reference: undefined }));
    assert.strictEqual(await PR.gatePaystackRent(db, "root1", "5001", "REF2", 4000, "mpesa"), "held");
    const c = db.get(db.list("users/root1/syncConflicts/")[0]); assert.deepStrictEqual([c.kind, c.second.source], ["paystack_vs_manual", "paystack"]); assert.strictEqual(paid(db), 4000);
  });
  await ok("an invoice that is not synced yet is skipped (caller credits the old way); bad data never throws", async () => {
    const db = useDb(seed()); assert.strictEqual(await PR.gatePaystackRent(db, "root1", "9999", "R", 1, "mpesa"), "skipped");
    db.seed({ "users/root1/invoices/6000": { propertyId: 7 } }); assert.strictEqual(await PR.gatePaystackRent(db, "root1", "6000", "R", 1, "mpesa"), "skipped");
  });

  console.log("resolutions");
  const resolve = (db, actor, kind, extra = {}) => R.resolveConflict(db, actor, { conflictId: db.list("users/root1/syncConflicts/")[0].split("/").pop(), kind, note: "checked with the tenant", ...extra });
  await ok("keep_first: second dropped, first unflagged, conflict resolved with audit and both actors told", async () => {
    const db = useDb(seed()); await mkConflict(db); await resolve(db, adm, "keep_first");
    const c = db.get(db.list("users/root1/syncConflicts/")[0]); assert.deepStrictEqual([c.status, c.resolution.kind, c.resolution.by.uid], ["resolved", "keep_first", "ADM1"]);
    assert.deepStrictEqual([applied(db).map((p) => p.uid), paid(db)], [["P1"], 4000]); assert.ok(!db.get("users/root1/invoices/5001/payments/P1").hasOpenConflict);
    assert.ok(db.list("users/root1/audit/").some((a) => db.get(a).action === "conflict.resolve"));
    const told = db.list("users/root1/notifications/").map((p) => db.get(p)).filter((n) => n.id.startsWith("res_")).map((n) => n.toUid).sort(); assert.deepStrictEqual(told, ["AG1", "AG2"]);
    assert.ok(db.list("users/root1/notifications/").map((p) => db.get(p)).filter((n) => n.id.startsWith("cf_")).every((n) => n.persistent === false && n.readAt), "persistent notifications cleared by the resolution");
  });
  await ok("accept_second: first reversed (reversalOf), second applied, near key and invoice follow", async () => {
    const db = useDb(seed()); await mkConflict(db); await resolve(db, owner, "accept_second");
    assert.strictEqual(db.get("users/root1/invoices/5001/payments/P1").status, "reversed");
    const rev = payments(db).find((p) => p.reversalOf === "P1"); assert.deepStrictEqual([rev.status, rev.amount, rev.source], ["reversed", 4000, "manual"]);
    assert.deepStrictEqual([applied(db).map((p) => p.uid), paid(db)], [["P2"], 3500]); assert.strictEqual(db.get(`users/root1/paymentNear/${db.get("users/root1/invoices/5001/payments/P2").nfp}`).paymentUid, "P2");
    assert.ok(db.get(`users/root1/paymentKeys/${db.get("users/root1/invoices/5001/payments/P2").fp}`));
  });
  await ok("modify: needs an amount and a note; reverses the first and writes ONE corrected manual payment", async () => {
    const db = useDb(seed()); await mkConflict(db);
    await rejects(resolve(db, owner, "modify"), "invalid-argument"); await rejects(resolve(db, owner, "modify", { amount: 3800, note: "ok" }), "invalid-argument");
    await resolve(db, owner, "modify", { amount: 3800 });
    const a = applied(db); assert.deepStrictEqual([a.length, a[0].amount, a[0].source, a[0].notes.startsWith("Corrected")], [1, 3800, "manual", true]); assert.strictEqual(paid(db), 3800);
    assert.deepStrictEqual([db.get("users/root1/invoices/5001/payments/P1").status, db.get(db.list("users/root1/syncConflicts/")[0]).resolution.amount], ["reversed", 3800]);
  });
  await ok("keep_both: two real part payments, invoice credited with both", async () => {
    const db = useDb(seed()); await mkConflict(db); await resolve(db, owner, "keep_both");
    assert.deepStrictEqual([applied(db).map((p) => p.uid).sort(), paid(db)], [["P1", "P2"], 7500]); assert.ok(!db.get("users/root1/invoices/5001/payments/P1").hasOpenConflict);
  });
  await ok("who may resolve: the owner or the office_admin of that office; a note is mandatory; a decision is final", async () => {
    const db = useDb(seed()); await mkConflict(db);
    const other = { ...adm, uid: "ADM2", officeId: "msa" }, ag = { ...adm, uid: "AG1", role: "agent" };
    await rejects(resolve(db, other, "keep_first"), "permission-denied", "forbidden-role"); await rejects(resolve(db, ag, "keep_first"), "permission-denied", "forbidden-role");
    await rejects(resolve(db, adm, "keep_first", { note: "no" }), "invalid-argument");
    await resolve(db, adm, "keep_first"); await resolve(db, adm, "keep_first");                         // same decision again: no-op
    await rejects(resolve(db, owner, "accept_second"), "failed-precondition", "already-resolved");
    assert.deepStrictEqual(applied(db).map((p) => p.uid), ["P1"]);
  });
  await ok("overpay resolutions: keep_first reverses the excess payment; accept keeps it", async () => {
    let db = useDb(seed()); await G.applyPayment(db, root, pay({ uid: "P1", amount: 9000 })); await G.applyPayment(db, root, pay({ uid: "P2", amount: 2000, paymentDate: "2026-11-20", reference: "Q3" }));
    await resolve(db, owner, "keep_first"); assert.deepStrictEqual([applied(db).map((p) => p.uid), paid(db)], [["P1"], 9000]);
    db = useDb(seed()); await G.applyPayment(db, root, pay({ uid: "P1", amount: 9000 })); await G.applyPayment(db, root, pay({ uid: "P2", amount: 2000, paymentDate: "2026-11-20", reference: "Q3" }));
    await resolve(db, owner, "accept_second"); assert.deepStrictEqual(applied(db).map((p) => p.uid).sort(), ["P1", "P2"]); assert.ok(!db.get("users/root1/invoices/5001/payments/P2").hasOpenConflict);
  });
  console.log("invoice gate");
  await ok("invoiceKeys: identical total -> duplicate; different total -> invoice_amount conflict, second held", async () => {
    const db = useDb(new DB().seed({ "users/root1": root, "users/root1/offices/nbo": { adminUid: "ADM1" } }));
    const inv = (id, total) => ({ rootId: "root1", invoiceId: id, propertyId: 7, tenantId: 222, billingMonth: "2026-12", totalAmount: total, actor: agent, officeId: "nbo", doc: { id, propertyId: 7, tenantId: 222, billingMonth: "2026-12", totalAmount: total } });
    assert.deepStrictEqual((await G.applyInvoice(db, root, inv(7001, 9000))).result, "created");
    assert.deepStrictEqual(await G.applyInvoice(db, root, inv(7002, 9000)), { result: "duplicate", invoiceId: 7001 });
    const c = await G.applyInvoice(db, root, inv(7003, 9500)); assert.strictEqual(c.result, "conflict"); assert.ok(!db.get("users/root1/invoices/7003"));
    await R.resolveConflict(db, owner, { conflictId: c.conflictId, kind: "modify", amount: 9200, note: "agreed with the landlord" });
    assert.deepStrictEqual([db.get("users/root1/invoices/7001").totalAmount, db.get("users/root1/invoices/7001").arrears], [9200, 9200]);
  });
  done();
})();
