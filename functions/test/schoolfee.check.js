/* Shule Yangu school fees (PAY side) against in-memory Firestores and a mocked Paystack. No network, no emulator.
 * Run:  cd functions && npm run build && node test/schoolfee.check.js   (exit 1 on failure) */
process.env.PAYSTACK_SECRET_KEY = "sk_test_x"; process.env.SCHOOLFEE_API_KEY = "sf-key-for-tests";
process.env.HP_SMS_USERID = "u"; process.env.HP_SMS_APIKEY = "k"; process.env.HP_SMS_PASSWORD = "p"; process.env.HP_SMS_SENDERID = "s";
const assert = require("assert"); const path = require("path"); const axios = require("axios");
const { FakeDb, install } = require("./lmm-fake-firestore");
const pay = new FakeDb(); install(pay);            // PAY's own database (split-code cache)
const reg = new FakeDb();                           // the MyRegister database
const L = (...p) => require(path.join(__dirname, "..", "lib", ...p));
const D = L("schoolfees", "db"); D.setSchoolFeeDbForTests(() => reg);
const M = L("schoolfees", "feeMath"), PC = L("schoolfees", "payCode"), A = L("schoolfees", "auth"), S = L("schoolfees", "service");

const charges = new Map(), splits = [];
axios.post = async (url, body) => {
  if (url.includes("hostpinnacle")) return { data: { status: "success" } };
  if (url.endsWith("/split")) { splits.push(body); return { data: { status: true, data: { split_code: "SPL_t" + splits.length } } }; }
  if (url.endsWith("/charge")) { charges.set(body.reference, { amount: body.amount, status: "success", split: body.split_code, body }); return { data: { status: true, data: { display_text: "Check your phone" } } }; }
  throw new Error("unexpected POST " + url);
};
axios.get = async (url) => {
  const m = url.match(/\/transaction\/verify\/(.+)$/);
  if (m) { const c = charges.get(decodeURIComponent(m[1])); if (!c) throw new Error("404"); return { data: { status: true, data: { status: c.status, reference: decodeURIComponent(m[1]), currency: "KES", amount: c.amount, fees: Math.ceil(c.amount * 0.015) } } }; }
  throw new Error("unexpected GET " + url);
};

const ALPHA = PC.ALPHABET;
const CODE = (() => { const body = "7K4M2"; for (const c of ALPHA) if (PC.checkPayCode(body + c).ok) return body + c; })();
const KES = (n) => Math.round(n * 100);
const PHONE = "0712345678";
const seed = (o = {}) => {
  reg.store.clear(); pay.store.clear(); charges.clear(); splits.length = 0;
  reg.seed(`schoolCodes/${CODE}`, { schoolId: "S1" });
  reg.seed("schools/S1", { name: "Greenfield Primary", supportAgents: { "COG-0007": { addedAt: 1 } } });
  reg.seed("schoolFeeSettings/S1", { parentSharePct: o.share ?? 100, payCode: CODE });
  reg.seed("schoolSettlement/S1", { subaccountCode: "ACCT_abc", status: o.status ?? "verified", holdUntil: o.holdUntil ?? 0 });
  reg.seed("students/st1", { schoolId: "S1", admissionNo: "1042", name: "Amani Wekesa", classCode: "Grade 4A" });
  reg.seed("studentAccounts/S1_st1", { charges: {
    t1: { name: "Term 1 tuition", termKey: "2027_T1", amountMinor: KES(7000), paidMinor: 0, balanceMinor: KES(7000), dueAt: 100, source: "class" },
    t2: { name: "Term 1 transport", termKey: "2027_T1", amountMinor: KES(3000), paidMinor: 0, balanceMinor: KES(3000), dueAt: 200, source: "class" } }, creditMinor: 0 });
};
let passed = 0, failed = 0; const queue = []; const ok = (n, f) => queue.push([n, f]);

ok("fee math: same vectors as Register", () => {
  const q = M.quote(KES(10000), 100); assert.strictEqual(q.chargeMinor, KES(10178)); assert.strictEqual(q.schoolNetMinor, KES(10000));
  assert.strictEqual(M.quote(KES(10000), 0).schoolNetMinor, KES(9825)); assert.strictEqual(M.quote(KES(10000), 50).platformNetMinor, KES(25));
});
ok("pay code check catches typos", () => {
  assert.ok(PC.checkPayCode("sy-" + CODE).ok); const bad = CODE.slice(0, 2) + (CODE[2] === "2" ? "3" : "2") + CODE.slice(3); assert.strictEqual(PC.checkPayCode(bad).ok, false);
});
ok("auth: signature, stale timestamp, missing key, tampered body", () => {
  const body = '{"action":"x"}', ts = Date.now(), key = "k";
  assert.ok(A.verifyRequest(key, String(ts), A.sign(key, ts, body), body).ok);
  assert.strictEqual(A.verifyRequest(key, String(ts), A.sign(key, ts, body), body + " ").ok, false);
  assert.strictEqual(A.verifyRequest(key, String(ts - 600000), A.sign(key, ts - 600000, body), body).ok, false);
  assert.strictEqual(A.verifyRequest("", String(ts), "x", body).status, 503);
});
ok("challenge: round trip, tamper, expiry", () => {
  const c = { v: 1, sc: "S1", st: "st1", ph: "x", exp: Date.now() + 1000 }; const t = A.makeChallenge("k", c);
  assert.deepStrictEqual(A.readChallenge("k", t), c); assert.strictEqual(A.readChallenge("k", t.slice(0, -2) + "00"), null);
  assert.strictEqual(A.readChallenge("k", t, Date.now() + 5000), null); assert.strictEqual(A.readChallenge("other", t), null);
});
ok("collection stays off until the school chose, Desk verified and the hold passed", () => {
  const now = 1000;
  assert.strictEqual(S.collectionState({ parentSharePct: null }, { status: "verified", subaccountCode: "ACCT_a" }, now).active, false);
  assert.strictEqual(S.collectionState({ parentSharePct: 50 }, { status: "pending", subaccountCode: "ACCT_a" }, now).active, false);
  assert.strictEqual(S.collectionState({ parentSharePct: 50 }, { status: "verified", subaccountCode: "ACCT_a", holdUntil: 2000 }, now).active, false);
  assert.strictEqual(S.collectionState({ parentSharePct: 50 }, { status: "verified", subaccountCode: "bad", holdUntil: 0 }, now).active, false);
  assert.strictEqual(S.collectionState({ parentSharePct: 0 }, { status: "verified", subaccountCode: "ACCT_a", holdUntil: 0 }, now).active, true);
});
ok("resolve: masks the name, refuses unknown codes and unverified schools", async () => {
  seed(); const r = await S.resolvePayer({ payCode: "SY-" + CODE, admissionNo: " 1042 ", payerPhone: PHONE });
  assert.ok(r.ok); assert.strictEqual(r.studentMasked, "A*** W***"); assert.strictEqual(r.schoolName, "Greenfield Primary");
  assert.strictEqual((await S.resolvePayer({ payCode: "SY-ZZZZZZ", admissionNo: "1042", payerPhone: PHONE })).code, "BAD_CODE");
  seed({ status: "pending" }); assert.strictEqual((await S.resolvePayer({ payCode: CODE, admissionNo: "1042", payerPhone: PHONE })).code, "NOT_ACCEPTING");
  seed({ holdUntil: Date.now() + 3600000 }); assert.strictEqual((await S.resolvePayer({ payCode: CODE, admissionNo: "1042", payerPhone: PHONE })).code, "NOT_ACCEPTING");
});
ok("resolve: two students with one admission number flags Desk and starts nothing", async () => {
  seed(); reg.seed("students/st2", { schoolId: "S1", admissionNo: "1042", name: "Other Child" });
  const r = await S.resolvePayer({ payCode: CODE, admissionNo: "1042", payerPhone: PHONE });
  assert.strictEqual(r.code, "FLAGGED"); const reqs = reg.list("desk_requests"); assert.strictEqual(reqs.length, 1);
  const item = reg.read(reqs[0]); assert.strictEqual(item.category, "payments"); assert.deepStrictEqual(item.targetDeskCodes, ["COG-0007"]); assert.ok(item.message.includes("5678"));
  assert.strictEqual(reg.list("feePayments").length, 0);
});
ok("pay: wrong first name twice flags Desk; no money moves", async () => {
  seed(); const r = await S.resolvePayer({ payCode: CODE, admissionNo: "1042", payerPhone: PHONE });
  assert.strictEqual((await S.startPayment({ challenge: r.challenge, confirmName: "Brian", phone: PHONE })).code, "NAME_MISMATCH");
  assert.strictEqual((await S.startPayment({ challenge: r.challenge, confirmName: "Brian", phone: PHONE })).code, "FLAGGED");
  assert.strictEqual((await S.startPayment({ challenge: r.challenge, confirmName: "Amani", phone: PHONE })).code, "FLAGGED"); // locked once flagged
  assert.strictEqual(reg.list("desk_requests").length, 1); assert.strictEqual(charges.size, 0);
});
ok("pay: full balance, parent pays all: server-computed quote and inline split to the school", async () => {
  seed(); const r = await S.resolvePayer({ payCode: CODE, admissionNo: "1042", payerPhone: PHONE });
  const p = await S.startPayment({ challenge: r.challenge, confirmName: " amani ", phone: PHONE });
  assert.ok(p.ok, JSON.stringify(p)); assert.strictEqual(p.feeMinor, KES(10000)); assert.strictEqual(p.chargeMinor, KES(10178)); assert.strictEqual(p.balanceMinor, 0);
  const c = charges.get(p.reference); assert.strictEqual(c.amount, KES(10178)); assert.strictEqual(c.body.split_code, undefined);
  assert.strictEqual(splits.length, 0);
  assert.strictEqual(c.body.subaccount, "ACCT_abc"); assert.strictEqual(c.body.bearer, "subaccount"); assert.strictEqual(c.body.transaction_charge, KES(25));
  assert.strictEqual(reg.read(`feePayments/${p.reference}`).status, "pending");
});
ok("pay: a small payment with the school paying the cost never leaves our share negative", async () => {
  seed({ share: 0 }); const r = await S.resolvePayer({ payCode: CODE, admissionNo: "1042", payerPhone: PHONE });
  const p = await S.startPayment({ challenge: r.challenge, confirmName: "Amani", phone: PHONE, amountMinor: KES(50) });
  assert.ok(p.ok, JSON.stringify(p));
  const b = charges.get(p.reference).body;
  assert.strictEqual(b.transaction_charge, 13); assert.strictEqual(b.bearer, "subaccount"); assert.ok(b.transaction_charge < b.amount);
});
ok("pay: callers cannot choose the money. Over-balance and tiny amounts are refused", async () => {
  seed(); const r = await S.resolvePayer({ payCode: CODE, admissionNo: "1042", payerPhone: PHONE });
  assert.strictEqual((await S.startPayment({ challenge: r.challenge, confirmName: "Amani", phone: PHONE, amountMinor: KES(10001) })).code, "BAD_AMOUNT");
  assert.strictEqual((await S.startPayment({ challenge: r.challenge, confirmName: "Amani", phone: PHONE, amountMinor: 50 })).code, "BAD_AMOUNT");
  assert.strictEqual((await S.startPayment({ challenge: r.challenge, confirmName: "Amani", phone: PHONE, amountMinor: 1000.5 })).code, "BAD_AMOUNT");
});
ok("settle: part-payment goes to the oldest item, receipt is made, a second webhook changes nothing", async () => {
  seed({ share: 0 }); const r = await S.resolvePayer({ payCode: CODE, admissionNo: "1042", payerPhone: PHONE });
  const p = await S.startPayment({ challenge: r.challenge, confirmName: "Amani", phone: PHONE, amountMinor: KES(8000) });
  assert.ok(p.ok); assert.strictEqual(p.chargeMinor, KES(8000));
  assert.strictEqual(await S.settleFeePayment(p.reference, KES(8000)), "credited");
  const acc = reg.read("studentAccounts/S1_st1");
  assert.strictEqual(acc.charges.t1.balanceMinor, 0); assert.strictEqual(acc.charges.t2.balanceMinor, KES(2000)); assert.strictEqual(acc.owedMinor, KES(2000));
  const pay1 = reg.read(`feePayments/${p.reference}`); assert.strictEqual(pay1.status, "success"); assert.ok(/^SYR-\d{4}-[A-Z0-9]{6}$/.test(pay1.receiptNo));
  const rc = reg.read(`feeReceipts/${pay1.receiptNo}`); assert.strictEqual(rc.amountMinor, KES(8000)); assert.strictEqual(rc.balanceAfterMinor, KES(2000)); assert.strictEqual(rc.payerPhoneLast4, "5678");
  assert.strictEqual(reg.list("feeNotifications").length, 1);
  assert.strictEqual(await S.settleFeePayment(p.reference, KES(8000)), "ignored");
  assert.strictEqual(reg.read("studentAccounts/S1_st1").owedMinor, KES(2000)); assert.strictEqual(reg.list("feeReceipts").length, 1);
  const v = await S.verifyReceipt({ receiptNo: pay1.receiptNo, verifyCode: rc.verifyCode }); assert.ok(v.valid); assert.strictEqual(v.studentMasked, "A*** W***");
  assert.strictEqual((await S.verifyReceipt({ receiptNo: pay1.receiptNo, verifyCode: "AAAAAAAA" })).valid, false);
});
ok("settle: an amount that does not match is rejected, nothing is credited", async () => {
  seed(); const r = await S.resolvePayer({ payCode: CODE, admissionNo: "1042", payerPhone: PHONE });
  const p = await S.startPayment({ challenge: r.challenge, confirmName: "Amani", phone: PHONE });
  charges.get(p.reference).amount = KES(5000); // Paystack says a different amount was paid
  assert.strictEqual(await S.settleFeePayment(p.reference, KES(5000)), "rejected");
  assert.strictEqual(reg.read(`feePayments/${p.reference}`).status, "rejected_amount"); assert.strictEqual(reg.read("studentAccounts/S1_st1").owedMinor, undefined); assert.strictEqual(reg.list("feeReceipts").length, 0);
});
ok("settle: tampered stored quote is caught even when Paystack agrees with it", async () => {
  seed(); const r = await S.resolvePayer({ payCode: CODE, admissionNo: "1042", payerPhone: PHONE });
  const p = await S.startPayment({ challenge: r.challenge, confirmName: "Amani", phone: PHONE });
  reg.seed(`feePayments/${p.reference}`, { ...reg.read(`feePayments/${p.reference}`), chargeMinor: KES(100) }); charges.get(p.reference).amount = KES(100);
  assert.strictEqual(await S.settleFeePayment(p.reference, KES(100)), "rejected");
});
ok("settle: unknown reference and failure marking", async () => {
  seed(); assert.strictEqual(await S.settleFeePayment("SFP_nope", 1), "rejected");
  const r = await S.resolvePayer({ payCode: CODE, admissionNo: "1042", payerPhone: PHONE });
  const p = await S.startPayment({ challenge: r.challenge, confirmName: "Amani", phone: PHONE });
  await S.markFeePaymentFailed(p.reference, "Insufficient funds"); assert.strictEqual(reg.read(`feePayments/${p.reference}`).status, "failed");
  assert.strictEqual((await S.paymentStatus(p.reference)).status, "failed");
});

(async () => {
  for (const [name, fn] of queue) { try { await fn(); passed++; console.log("ok   -", name); } catch (e) { failed++; console.log("FAIL -", name, "\n      ", e && e.message ? e.message : e); } }
  console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
})();
