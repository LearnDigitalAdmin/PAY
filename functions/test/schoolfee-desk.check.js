/* Desk counter fee service. Run: cd functions && npm run build && node test/schoolfee-desk.check.js */
process.env.PAYSTACK_SECRET_KEY = "sk_test_x"; process.env.SCHOOLFEE_API_KEY = "sf-key-for-tests";
const assert = require("assert"); const path = require("path"); const axios = require("axios");
const { FakeDb, install } = require("./lmm-fake-firestore");
const pay = new FakeDb(); install(pay); const reg = new FakeDb();
const L = (...p) => require(path.join(__dirname, "..", "lib", ...p));
L("schoolfees", "db").setSchoolFeeDbForTests(() => reg);
const D = L("schoolfees", "desk"), S = L("schoolfees", "service"), PC = L("schoolfees", "payCode");
const charges = [], splits = []; let refuseSplit = false;
axios.post = async (url, body) => {
  if (url.endsWith("/split")) { splits.push(body); return { data: { status: true, data: { split_code: "SPL_t" } } }; }
  if (url.endsWith("/charge")) {
    charges.push(body);
    if (refuseSplit && body.split_code) throw Object.assign(new Error("bad split"), { response: { status: 400 } });
    return { data: { status: true, data: { display_text: "Check your phone" } } };
  }
  return { data: { status: "success" } };
};
axios.get = async (url) => { const ref = decodeURIComponent(url.split("verify/")[1]); const c = charges.find((x) => x.reference === ref); return { data: { status: true, data: { status: "success", reference: ref, currency: "KES", amount: c.amount, fees: 1 } } }; };
const CODE = (() => { for (const c of PC.ALPHABET) if (PC.checkPayCode("7K4M2" + c).ok) return "7K4M2" + c; })();
const PARENT = "0722000002";
const seed = () => {
  reg.store.clear(); pay.store.clear(); charges.length = 0; splits.length = 0; refuseSplit = false;
  reg.seed(`schoolCodes/${CODE}`, { schoolId: "S1" }); reg.seed("schools/S1", { name: "Greenfield" });
  reg.seed("schoolFeeSettings/S1", { parentSharePct: 100, payCode: CODE }); reg.seed("schoolSettlement/S1", { subaccountCode: "ACCT_school", status: "verified" });
  reg.seed("students/st1", { name: "Amina Otieno", schoolId: "S1", admissionNo: "A1", classCode: "Grade 7", parentPhone: PARENT });
  reg.seed("studentAccounts/S1_st1", { owedMinor: 1000000, creditMinor: 0, charges: { a: { name: "Tuition", termKey: "2026_T3", amountMinor: 1000000, paidMinor: 0, balanceMinor: 1000000, dueAt: 1, source: "structure" } } });
  pay.seed("desk_agents/u1", { agentCode: "COG-0005", status: "active", rank: "senior" });
  pay.seed("agents/u1", { paymentInfo: { accountId: "ACCT_agent" } });
};
const call = (action, x = {}, uid = "u1") => D.deskFeeAction(uid, { action, ...x });
const open = () => call("student", { payCode: CODE, admissionNo: "a1", firstName: "amina" });
let n = 0; const t = async (name, fn) => { seed(); await fn(); n++; console.log("ok   - " + name); };

(async () => {
  await t("only an approved desk; only a school that is switched on; wrong name reveals nothing", async () => {
    assert.strictEqual((await call("school", { payCode: CODE }, "stranger")).code, "FORBIDDEN");
    assert.strictEqual((await call("student", { payCode: CODE, admissionNo: "A1", firstName: "Wrong" })).code, "NO_MATCH");
    reg.seed("schoolSettlement/S1", { subaccountCode: "ACCT_school", status: "pending" });
    assert.strictEqual((await open()).code, "NOT_ACCEPTING");
  });
  await t("statement shows arrears and only a masked number on record; overpaying needs confirmation", async () => {
    const s = await open();
    assert.strictEqual(s.arrearsMinor, 1000000);
    assert.ok(s.phones[0].masked.includes("***") && !JSON.stringify(s).includes(PARENT));
    assert.strictEqual((await call("pay", { ticket: s.ticket, phoneRef: "parent", amountMinor: 1200000 })).code, "BAD_AMOUNT");
    assert.strictEqual((await call("statement", { ticket: s.ticket + "x" })).code, "TICKET");
    assert.strictEqual(charges.length, 0);
  });
  await t("pay the number on record: share from the service fee only, excess is credit, desk ledger event written once", async () => {
    const r = await call("pay", { ticket: (await open()).ticket, phoneRef: "parent", amountMinor: 1200000, allowOver: true });
    assert.ok(r.ok, r.message);
    const p = (await reg.doc(`feePayments/${r.reference}`).get()).data();
    const [school, agent] = splits[0].subaccounts;
    assert.strictEqual(school.share, p.chargeMinor - p.serviceFeeMinor);
    assert.strictEqual(agent.share, Math.floor(p.serviceFeeMinor * 0.3));
    assert.strictEqual(await S.settleFeePayment(r.reference, charges[0].amount), "credited");
    assert.strictEqual(await S.settleFeePayment(r.reference, charges[0].amount), "ignored");
    assert.strictEqual((await reg.doc("studentAccounts/S1_st1").get()).data().creditMinor, 200000);
    const ev = (await pay.doc(`desk_events/school_fee_${r.reference}`).get()).data();
    assert.strictEqual(Math.floor(ev.grossMinor * ev.agentSharePct / 100), agent.share);
    assert.strictEqual((await call("status", { reference: r.reference })).earnedMinor, agent.share);
  });
  await t("Paystack refusing the split falls back to the plain charge, with no desk event", async () => {
    refuseSplit = true;
    const r = await call("pay", { ticket: (await open()).ticket, payPhone: "0711000003" });
    assert.ok(r.ok, r.message);
    assert.strictEqual(charges[1].subaccount, "ACCT_school");
    await S.settleFeePayment(r.reference, charges[1].amount);
    assert.strictEqual((await pay.doc(`desk_events/school_fee_${r.reference}`).get()).data(), undefined);
  });
  console.log(`\n${n} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
