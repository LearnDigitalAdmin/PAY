/* Pay website fee pages (callables), level/stream structures and the WhatsApp line. Run: cd functions && npm run build && node test/schoolfee-portal.check.js */
process.env.PAYSTACK_SECRET_KEY = "sk_test_x"; process.env.SCHOOLFEE_API_KEY = "sf-key-for-tests";
process.env.HP_SMS_USERID = "u"; process.env.HP_SMS_APIKEY = "k"; process.env.HP_SMS_PASSWORD = "p"; process.env.HP_SMS_SENDERID = "s";
const assert = require("assert"); const path = require("path"); const axios = require("axios");
const { FakeDb, install } = require("./lmm-fake-firestore");
const pay = new FakeDb(); install(pay); const reg = new FakeDb();
const L = (...p) => require(path.join(__dirname, "..", "lib", ...p));
L("schoolfees", "db").setSchoolFeeDbForTests(() => reg);
const P = L("schoolfees", "portal"), N = L("schoolfees", "notify"), St = L("schoolfees", "structures"), PC = L("schoolfees", "payCode"), S = L("schoolfees", "service");
const sms = [], charges = new Map();
axios.post = async (url, body) => {
  if (url.includes("hostpinnacle") || url.includes("smsportal")) { sms.push(String(body)); return { data: { status: "success", message: "ok" } }; }
  if (url.endsWith("/split")) return { data: { status: true, data: { split_code: "SPL_t" } } };
  if (url.endsWith("/charge")) { charges.set(body.reference, { amount: body.amount }); return { data: { status: true, data: { display_text: "Check your phone" } } }; }
  throw new Error("unexpected POST " + url);
};
axios.get = async (url) => { const m = url.match(/verify\/(.+)$/); const c = charges.get(decodeURIComponent(m[1])); return { data: { status: true, data: { status: "success", reference: decodeURIComponent(m[1]), currency: "KES", amount: c.amount, fees: 1 } } }; };
const KES = (n) => Math.round(n * 100);
const CODE = (() => { const body = "7K4M2"; for (const c of PC.ALPHABET) if (PC.checkPayCode(body + c).ok) return body + c; })();
const call = (fn, uid, token, data) => fn.run({ auth: uid ? { uid, token } : undefined, data: data ?? {} });
const PARENT = { otp_phone: "+254712345678" }, STRANGER = { otp_phone: "+254799000111" }, ADMIN = { otp_phone: "+254700111222" };
const seed = () => {
  reg.store.clear(); pay.store.clear(); charges.clear(); sms.length = 0;
  reg.seed(`schoolCodes/${CODE}`, { schoolId: "S1" });
  reg.seed("schools/S1", { name: "Greenfield Primary", adminUid: "adm1", adminPhone: "0700111222", phone: "0700111222" });
  reg.seed("feeSchoolIndex/S1", { schoolId: "S1", name: "Greenfield Primary", nameLower: "greenfield primary", payCode: CODE });
  reg.seed("schoolFeeSettings/S1", { parentSharePct: 100, payCode: CODE }); reg.seed("schoolSettlement/S1", { subaccountCode: "ACCT_abc", status: "verified", holdUntil: 0 });
  reg.seed("classStructures/S1", { classes: ["Grade 6A", "Grade 6B", "Grade 7"], levels: ["Grade 6", "Grade 7"] });
  reg.seed("users/adm1", { role: "schoolAdmin", schoolId: "S1", schoolName: "Greenfield Primary", phone: "0700111222", email: "head@green.ke", messageTokens: 100 });
  reg.seed("users/t1", { role: "teacherAdmin", schoolId: "S1", schoolName: "Greenfield Primary", phone: "+254700333444", assignedClasses: ["Grade 6A"] });
  reg.seed("students/st1", { schoolId: "S1", admissionNo: "1042", name: "Amani Wekesa", classCode: "Grade 6A", parentPhone: "0712345678" });
  reg.seed("students/st2", { schoolId: "S1", admissionNo: "2001", name: "Brian Otieno", classCode: "Grade 6B", parentPhone: "0722000111", parentWhatsApp: "0722000111" });
  const ch = (n, amt) => ({ [n]: { name: n, termKey: "2027_T1", amountMinor: amt, paidMinor: 0, balanceMinor: amt, dueAt: Date.UTC(2027, 0, 30), source: "class" } });
  reg.seed("studentAccounts/S1_st1", { schoolId: "S1", studentId: "st1", studentName: "Amani Wekesa", classCode: "Grade 6A", owedMinor: KES(10000), charges: ch("Tuition", KES(10000)) });
  reg.seed("studentAccounts/S1_st2", { schoolId: "S1", studentId: "st2", studentName: "Brian Otieno", classCode: "Grade 6B", owedMinor: KES(500), charges: ch("Lunch", KES(500)) });
  reg.seed("feeStructures/S1_2027_T1_Grade-6", { schoolId: "S1", termKey: "2027_T1", classCode: "Grade 6", items: [{ id: "i1", name: "Tuition", amountMinor: KES(10000) }], dueAt: Date.UTC(2027, 1, 28), updatedAt: 1 });
};
const queue = []; const ok = (n, f) => queue.push([n, f]); let passed = 0, failed = 0;
const rejects = async (p, code) => { try { await p; } catch (e) { assert.strictEqual(e.code, code, `${e.code}: ${e.message}`); return e; } assert.fail("should have been refused"); };

ok("no sign-in, or a sign-in without a verified phone/email, is refused", async () => {
  seed(); await rejects(call(P.feeMe, null, null), "unauthenticated"); await rejects(call(P.feeMe, "u1", {}), "permission-denied");
});
ok("parent: children appear automatically from the phone on the student record, with balances and totals", async () => {
  seed(); const r = await call(P.feeMe, "u1", PARENT);
  assert.deepStrictEqual(r.children.map((c) => [c.studentId, c.via, c.owedMinor]), [["st1", "phone", KES(10000)]]); assert.strictEqual(r.totals.owedMinor, KES(10000)); assert.deepStrictEqual(r.schools, []);
});
ok("school staff are recognised automatically by phone (and by email), with their role", async () => {
  seed(); assert.deepStrictEqual((await call(P.feeMe, "u9", ADMIN)).schools, [{ schoolId: "S1", schoolName: "Greenfield Primary", role: "schoolAdmin" }]);
  assert.strictEqual((await call(P.feeMe, "u8", { otp_email: "Head@Green.ke" })).schools[0].role, "schoolAdmin");
});
ok("find a school by the start of its name; short searches refused; only the name and id come back", async () => {
  seed(); const r = await call(P.feeFindSchool, "u1", PARENT, { q: "Green" }); assert.deepStrictEqual(r.schools, [{ schoolId: "S1", name: "Greenfield Primary" }]);
  await rejects(call(P.feeFindSchool, "u1", PARENT, { q: "Gr" }), "invalid-argument"); assert.deepStrictEqual((await call(P.feeFindSchool, "u1", PARENT, { q: "Zzz" })).schools, []);
});
ok("manual link by admission number + first name, then it shows for that account only; unlink removes it", async () => {
  seed(); await rejects(call(P.feeLinkChild, "u2", STRANGER, { schoolId: "S1", admissionNo: "2001", firstName: "Wrong" }), "not-found");
  const r = await call(P.feeLinkChild, "u2", STRANGER, { schoolId: "S1", admissionNo: " 2001 ", firstName: "brian" }); assert.strictEqual(r.studentId, "st2");
  assert.deepStrictEqual((await call(P.feeMe, "u2", STRANGER)).children.map((c) => [c.studentId, c.via]), [["st2", "linked"]]);
  assert.strictEqual((await call(P.feeMe, "u3", { otp_phone: "+254711000222" })).children.length, 0);
  await call(P.feeUnlinkChild, "u2", STRANGER, { studentId: "st2" }); assert.strictEqual((await call(P.feeMe, "u2", STRANGER)).children.length, 0);
});
ok("manual link by the parent's recorded phone + first name, with the school chosen by pay code", async () => {
  seed(); const r = await call(P.feeLinkChild, "u2", STRANGER, { payCode: "SY-" + CODE, parentPhone: "0722 000 111", firstName: "Brian" }); assert.strictEqual(r.studentId, "st2");
});
ok("two children match: nothing is linked and Desk is flagged", async () => {
  seed(); reg.seed("students/st3", { schoolId: "S1", admissionNo: "2001", name: "Brian Other", classCode: "Grade 7" });
  const e = await rejects(call(P.feeLinkChild, "u2", STRANGER, { schoolId: "S1", admissionNo: "2001", firstName: "Brian" }), "failed-precondition"); assert.ok(/Desk agent/.test(e.message));
  assert.strictEqual(reg.list("desk_requests").length, 1); assert.strictEqual((await call(P.feeMe, "u2", STRANGER)).children.length, 0);
});
ok("too many wrong tries are stopped", async () => {
  seed(); for (let i = 0; i < 8; i++) await rejects(call(P.feeLinkChild, "u2", STRANGER, { schoolId: "S1", admissionNo: "2001", firstName: "Nope" }), "not-found");
  await rejects(call(P.feeLinkChild, "u2", STRANGER, { schoolId: "S1", admissionNo: "2001", firstName: "Brian" }), "resource-exhausted");
});
ok("pay: only for a child on your account; cost shown by quote; STK started; status then receipt link", async () => {
  seed(); await rejects(call(P.feePayChild, "u2", STRANGER, { studentId: "st1", payPhone: "0712345678" }), "permission-denied");
  const q = await call(P.feeQuoteChild, "u1", PARENT, { studentId: "st1", amountMinor: KES(4000) }); assert.strictEqual(q.feeMinor, KES(4000)); assert.ok(q.chargeMinor > q.feeMinor);
  const p = await call(P.feePayChild, "u1", PARENT, { studentId: "st1", amountMinor: KES(4000), payPhone: "0712345678" }); assert.ok(p.ok); assert.strictEqual(reg.read(`feePayments/${p.reference}`).initiatedBy, "parent");
  assert.strictEqual((await call(P.feePayStatus, "u1", PARENT, { reference: p.reference })).status, "pending");
  await rejects(call(P.feePayStatus, "u2", STRANGER, { reference: p.reference }), "not-found");
  assert.strictEqual(await S.settleFeePayment(p.reference, charges.get(p.reference).amount), "credited");
  const s = await call(P.feePayStatus, "u1", PARENT, { reference: p.reference }); assert.strictEqual(s.status, "success"); assert.ok(/^https:\/\/pay\.samuhia\.co\.ke\/s\//.test(s.link));
  const me = await call(P.feeMe, "u1", PARENT); assert.strictEqual(me.totals.owedMinor, KES(6000)); assert.strictEqual(me.totals.paidTotalMinor, KES(4000)); assert.strictEqual(me.children[0].receipts.length, 1);
});
ok("school overview: admin sees money; a teacher only their classes; a stranger nothing", async () => {
  seed(); const a = await call(P.feeSchoolOverview, "u9", ADMIN, { schoolId: "S1" });
  assert.strictEqual(a.totals.owedMinor, KES(10500)); assert.strictEqual(a.collecting.payCode, CODE); assert.deepStrictEqual(a.classes.map((c) => c.classCode), ["Grade 6A", "Grade 6B"]);
  const t = await call(P.feeSchoolOverview, "u7", { otp_phone: "+254700333444" }, { schoolId: "S1" }); assert.strictEqual(t.totals.owedMinor, KES(10000)); assert.strictEqual(t.collecting, null); assert.strictEqual(t.totals.collectedTotalMinor, 0);
  await rejects(call(P.feeSchoolOverview, "u2", STRANGER, { schoolId: "S1" }), "permission-denied");
});
ok("a level structure serves every stream; a stream's own structure wins", async () => {
  seed(); let m = await St.structuresForClass("S1", "Grade 6B"); assert.strictEqual(m.length, 1); assert.strictEqual(m[0].data().classCode, "Grade 6");
  reg.seed("feeStructures/S1_2027_T1_Grade-6B", { schoolId: "S1", termKey: "2027_T1", classCode: "Grade 6B", items: [{ id: "i1", name: "Tuition", amountMinor: KES(12000) }], dueAt: 1, updatedAt: 1 });
  m = await St.structuresForClass("S1", "Grade 6B"); assert.strictEqual(m[0].data().classCode, "Grade 6B"); assert.strictEqual((await St.structuresForClass("S1", "Grade 6A"))[0].data().classCode, "Grade 6");
  assert.deepStrictEqual(await St.rosterClasses("S1", "Grade 6", "2027_T1"), ["Grade 6A"]);
});
ok("structure SMS for a level goes to every stream's parents and carries the WhatsApp line; cost is 3x", async () => {
  seed(); const before = reg.read("users/adm1").messageTokens;
  const r = await N.sendStructureSms({ schoolId: "S1", classCode: "Grade 6", termKey: "2027_T1", requestedBy: "adm1" }); assert.ok(r.ok, JSON.stringify(r)); assert.strictEqual(r.recipients, 2);
  const text = decodeURIComponent(sms.join(" ")).replace(/\+/g, " "); assert.ok(text.includes("wa.me/254101716473"), text); assert.ok(text.includes("Term 1 fees for Grade 6"));
  assert.strictEqual(before - reg.read("users/adm1").messageTokens, r.tokens); assert.strictEqual(r.tokens % 3, 0);
});
(async () => { for (const [name, fn] of queue) { try { await fn(); passed++; console.log("ok   -", name); } catch (e) { failed++; console.log("FAIL -", name, "\n      ", e && e.message ? e.message : e); } } console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0); })();
