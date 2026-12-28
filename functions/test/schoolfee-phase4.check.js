/* Shule Yangu phase 4 (PAY side): branded documents, token-charged notifications, bot login and role actions.
 * Run:  cd functions && npm run build && node test/schoolfee-phase4.check.js */
process.env.PAYSTACK_SECRET_KEY = "sk_test_x"; process.env.SCHOOLFEE_API_KEY = "sf-key-for-tests";
process.env.HP_SMS_USERID = "u"; process.env.HP_SMS_APIKEY = "k"; process.env.HP_SMS_PASSWORD = "p"; process.env.HP_SMS_SENDERID = "s";
const assert = require("assert"); const path = require("path"); const axios = require("axios");
const { FakeDb, install } = require("./lmm-fake-firestore");
const pay = new FakeDb(); install(pay); const reg = new FakeDb();
const L = (...p) => require(path.join(__dirname, "..", "lib", ...p));
L("schoolfees", "db").setSchoolFeeDbForTests(() => reg);
const R = L("schoolfees", "render"), N = L("schoolfees", "notify"), B = L("schoolfees", "bot"), S = L("schoolfees", "service"), A = L("schoolfees", "auth"), PC = L("schoolfees", "payCode");

const sms = [], charges = new Map();
axios.post = async (url, body, cfg) => {
  if (url.includes("hostpinnacle") || url.includes("smsportal")) { sms.push({ url, body: String(body) }); return { data: { status: "success", message: "ok" } }; }
  if (url.endsWith("/split")) return { data: { status: true, data: { split_code: "SPL_t" } } };
  if (url.endsWith("/charge")) { charges.set(body.reference, { amount: body.amount, status: "success" }); return { data: { status: true, data: { display_text: "Check your phone" } } }; }
  throw new Error("unexpected POST " + url);
};
axios.get = async (url) => {
  const m = url.match(/\/transaction\/verify\/(.+)$/);
  if (m) { const c = charges.get(decodeURIComponent(m[1])); return { data: { status: true, data: { status: "success", reference: decodeURIComponent(m[1]), currency: "KES", amount: c.amount, fees: 1 } } }; }
  throw new Error("unexpected GET " + url);
};
const smsTexts = () => sms.map((s) => decodeURIComponent(new URLSearchParams(s.body).get("msg") || s.body));

const KES = (n) => Math.round(n * 100);
const CODE = (() => { const body = "7K4M2"; for (const c of PC.ALPHABET) if (PC.checkPayCode(body + c).ok) return body + c; })();
const seed = (o = {}) => {
  reg.store.clear(); pay.store.clear(); charges.clear(); sms.length = 0;
  reg.seed(`schoolCodes/${CODE}`, { schoolId: "S1" });
  reg.seed("schools/S1", { name: "Greenfield Primary", adminUid: "adm1", adminPhone: "0700111222", phone: "0700111222" });
  reg.seed("schoolFeeSettings/S1", { parentSharePct: 100, payCode: CODE });
  reg.seed("schoolSettlement/S1", { subaccountCode: "ACCT_abc", status: "verified", holdUntil: 0 });
  reg.seed("users/adm1", { role: "schoolAdmin", schoolId: "S1", schoolName: "Greenfield Primary", phone: "0700111222", email: "head@green.ke", displayName: "Head", messageTokens: o.tokens ?? 100 });
  reg.seed("users/t1", { role: "teacherAdmin", schoolId: "S1", schoolName: "Greenfield Primary", phone: "+254700333444", displayName: "Teacher", assignedClasses: ["Grade 4A"], messageTokens: 0 });
  reg.seed("students/st1", { schoolId: "S1", admissionNo: "1042", name: "Amani Wekesa", classCode: "Grade 4A", parentPhone: "0712345678", parentWhatsApp: "254712345678" });
  reg.seed("students/st2", { schoolId: "S1", admissionNo: "2001", name: "Brian Otieno", classCode: "Grade 5B", parentPhone: "0722000111" });
  reg.seed("studentAccounts/S1_st1", { schoolId: "S1", studentId: "st1", studentName: "Amani Wekesa", classCode: "Grade 4A", owedMinor: KES(10000), creditMinor: 0, charges: { t1: { name: "Tuition", termKey: "2027_T1", amountMinor: KES(7000), paidMinor: 0, balanceMinor: KES(7000), dueAt: 100, source: "class" }, t2: { name: "Transport", termKey: "2027_T1", amountMinor: KES(3000), paidMinor: 0, balanceMinor: KES(3000), dueAt: 200, source: "class" } } });
  reg.seed("studentAccounts/S1_st2", { schoolId: "S1", studentId: "st2", studentName: "Brian Otieno", classCode: "Grade 5B", owedMinor: KES(500), charges: {} });
  reg.seed("classStructures/S1", { classes: ["Grade 4A", "Grade 5B"] });
};
const ok = (n, f) => queue.push([n, f]); const queue = []; let passed = 0, failed = 0;
const phoneTok = async (phone) => { const r = await B.botLogin({ phone }); assert.ok(r.ok, JSON.stringify(r)); const otp = pay.read(`schoolOtps/${require("crypto").createHash("sha256").update("+254" + phone.slice(-9)).digest("hex").slice(0, 32)}`); return otp; };
const login = async (phone) => { // reads the code back out of the SMS we "sent"
  sms.length = 0; const r = await B.botLogin({ phone }); assert.ok(r.ok, JSON.stringify(r));
  const code = /(\d{6})/.exec(smsTexts().join(" "))[1]; const v = await B.botVerify({ phone, code }); assert.ok(v.ok, JSON.stringify(v)); return v;
};

ok("documents: everything a school types is escaped; bad colour and logo fall back safely", () => {
  const b = R.makeBrand("Evil <b>School</b>", { displayName: '<script>alert(1)</script>', accent: "red;}</style>", tagline: '"><img src=x onerror=1>' }, "data:image/svg+xml;base64,PHN2Zz4=");
  assert.strictEqual(b.accent, R.DEFAULT_ACCENT); assert.strictEqual(b.logo, undefined);
  const html = R.receiptHtml(b, { receiptNo: "SYR-2701-ABCDEF", verifyCode: "ABCD2345", paidAt: Date.UTC(2027, 0, 5, 9), studentName: "<i>Amani</i>", admissionNo: "1042", classCode: "4A", amountMinor: KES(5000), parentExtraMinor: KES(89), chargedMinor: KES(5089), allocations: [{ name: "Tu<ition>", appliedMinor: KES(5000) }], creditAddedMinor: 0, balanceAfterMinor: KES(5000), payerPhoneLast4: "5678" }, "<svg></svg>");
  assert.ok(!html.includes("<script>") && !html.includes("<i>Amani") && !html.includes("<img src=x"));
  assert.ok(html.includes("&lt;script&gt;")); assert.ok(html.includes("SYR-2701-ABCDEF") && html.includes("ABCD2345"));
});
ok("documents: fee structure shows the year by term, matches items by name and marks unpublished terms", () => {
  const h = R.structureHtml(R.makeBrand("Greenfield Primary", {}), { termLabel: "Term 2 2027", termNo: 2, year: "2027", classCode: "Grade 4",
    items: [{ name: "Tuition", amountMinor: KES(8000) }], dueAt: Date.UTC(2027, 4, 3),
    others: [{ term: 1, items: [{ name: "tuition ", amountMinor: KES(7000) }, { name: "Exams<b>", amountMinor: KES(500) }], dueAt: Date.UTC(2027, 0, 4) }] });
  assert.strictEqual((h.match(/<td>Tuition<\/td>|<td>tuition<\/td>/g) || []).length, 1);
  assert.ok(h.includes(">15,000<") && h.includes(">15,500<") && h.includes("Total so far") && h.includes("To be advised") && h.includes("Exams&lt;b&gt;"));
});
ok("documents: header uses the school logo when valid, a designed monogram when not; footer carries the Samuhia products", () => {
  const png = "data:image/png;base64,iVBORw0KGgo=";
  assert.ok(R.receiptHtml(R.makeBrand("Greenfield Primary", { accent: "#112233" }, png), { receiptNo: "SYR-2701-ABCDEF", verifyCode: "ABCD2345", paidAt: 1, studentName: "A", admissionNo: "1", classCode: "4A", amountMinor: 100, parentExtraMinor: 0, chargedMinor: 100, allocations: [], creditAddedMinor: 0, balanceAfterMinor: 0, payerPhoneLast4: "1" }, "").includes(`class="lg"`));
  const h = R.structureHtml(R.makeBrand("Greenfield Primary", { accent: "#112233" }), { termLabel: "Term 1 2027", classCode: "4A", items: [{ name: "Tuition", amountMinor: KES(7000) }, { name: "Transport", amountMinor: KES(3000) }], dueAt: Date.UTC(2027, 1, 28), payCode: CODE, whatsapp: "0791286165" });
  assert.ok(h.includes(`class="mono">GP<`) && h.includes("#112233") && h.includes("KES 10,000") && h.includes("SY-" + CODE) && h.includes("0791286165"));
  assert.ok((h.match(/data:image\/png;base64/g) || []).length >= 7, "Shule Yangu + Samuhia + 5 products");
});
ok("tokens: 3 per SMS segment for receipts, growing with length", () => {
  assert.strictEqual(N.smsSegments("x".repeat(160)), 1); assert.strictEqual(N.smsSegments("x".repeat(161)), 2); assert.strictEqual(N.smsSegments("x".repeat(307)), 3);
  assert.strictEqual(N.tokensFor("x".repeat(160), 3), 3); assert.strictEqual(N.tokensFor("x".repeat(161), 3), 6); assert.strictEqual(N.smsSegments("é".repeat(71) + "\u2019"), 2);
});
const payAndSettle = async (tokens) => {
  seed({ tokens });
  const v = await login("0712345678");
  const p = await B.botAction("pPay", { phone: "0712345678", token: v.token, studentId: "st1", amountMinor: KES(4000), payPhone: "0712345678" });
  assert.ok(p.ok, JSON.stringify(p));
  assert.strictEqual(await S.settleFeePayment(p.reference, charges.get(p.reference).amount), "credited");
  return p;
};
ok("notify: receipt SMS to the parent (3x) and alert to the admin (1x); wallet charged once; link points at the short-link domain", async () => {
  const p = await payAndSettle(100); sms.length = 0;
  assert.strictEqual(await N.processNotification(p.reference), "sent");
  const t = smsTexts(); assert.strictEqual(t.length, 2, JSON.stringify(t));
  assert.ok(t.some((x) => /Greenfield Primary: KES 4,000 received for Amani\. Balance KES 6,000\. Receipt: https:\/\/pay\.samuhia\.co\.ke\/s\/[a-z0-9]{8}/.test(x)));
  assert.ok(t.some((x) => /Fee received KES 4,000: Amani Wekesa \(Grade 4A\)/.test(x)));
  const parents = new Set(["+254712345678"]); // parentPhone 0712345678 and parentWhatsApp 254712345678 are ONE parent
  const cost = parents.size * 3 * 1 + 1;
  assert.strictEqual(reg.read("users/adm1").messageTokens, 100 - cost); assert.strictEqual(reg.read(`feeNotifications/${p.reference}`).status, "sent");
  assert.strictEqual(await N.processNotification(p.reference), "skipped"); assert.strictEqual(reg.read("users/adm1").messageTokens, 100 - cost);
});
ok("notify: no tokens means the notice waits, nothing is sent, nothing is charged; after a top-up it goes out", async () => {
  const p = await payAndSettle(2); sms.length = 0;
  assert.strictEqual(await N.processNotification(p.reference), "held"); assert.strictEqual(sms.length, 0); assert.strictEqual(reg.read("users/adm1").messageTokens, 2);
  reg.seed("users/adm1", { ...reg.read("users/adm1"), messageTokens: 50 });
  assert.strictEqual((await N.processFeeNotifications(10)).sent, 1); assert.strictEqual(reg.read("users/adm1").messageTokens, 46);
});
ok("login: unknown numbers refused; wrong code counted and locked; a token only works for its own phone and is refused when expired", async () => {
  seed(); assert.strictEqual((await B.botLogin({ phone: "0799999999" })).code, "NOT_REGISTERED");
  sms.length = 0; await B.botLogin({ phone: "0712345678" });
  assert.strictEqual((await B.botVerify({ phone: "0712345678", code: "000000" })).code, "CODE_WRONG");
  assert.strictEqual((await B.botVerify({ phone: "0712345678", code: "000001" })).code, "CODE_WRONG");
  assert.strictEqual((await B.botVerify({ phone: "0712345678", code: "000002" })).code, "CODE_WRONG");
  assert.strictEqual((await B.botVerify({ phone: "0712345678", code: "000003" })).code, "CODE_LOCKED");
  const v = await login("0712345678");
  assert.strictEqual((await B.botAction("pChildren", { phone: "0722000111", token: v.token })).code, "LOGIN");   // someone else's token
  assert.strictEqual((await B.botAction("pChildren", { phone: "0712345678", token: v.token + "x" })).code, "LOGIN");
  assert.strictEqual((await B.botAction("pChildren", { phone: "0712345678", token: v.token }, Date.now() + 31 * 86400000)).code, "LOGIN");
});
ok("login: email fallback is for staff with an email on file", async () => {
  seed(); assert.strictEqual((await B.botLogin({ phone: "0712345678", channel: "email" })).code, "NO_EMAIL");
});
ok("parent: sees only their own child; balance, receipts, structure, pay", async () => {
  seed(); reg.seed("feeStructures/S1_2027_T1_Grade-4A", { schoolId: "S1", termKey: "2027_T1", classCode: "Grade 4A", items: [{ id: "i1", name: "Tuition", amountMinor: KES(7000) }], dueAt: Date.UTC(2027, 1, 28), updatedAt: 5 });
  const v = await login("0712345678"); const base = { phone: "0712345678", token: v.token };
  assert.deepStrictEqual((await B.botAction("pChildren", base)).children.map((c) => c.studentId), ["st1"]);
  assert.strictEqual((await B.botAction("pBalance", { ...base, studentId: "st2" })).code, "FORBIDDEN");
  const bal = await B.botAction("pBalance", { ...base, studentId: "st1" }); assert.strictEqual(bal.owedMinor, KES(10000)); assert.strictEqual(bal.charges.length, 2);
  const st = await B.botAction("pStructure", { ...base, studentId: "st1" }); assert.ok(/^https:\/\/pay\.samuhia\.co\.ke\/s\//.test(st.link)); assert.strictEqual(st.totalMinor, KES(7000));
  assert.strictEqual((await B.botAction("pPay", { ...base, studentId: "st2" })).code, "FORBIDDEN");
  assert.strictEqual((await B.botAction("pPay", { ...base, studentId: "st1", amountMinor: KES(20000) })).code, "BAD_AMOUNT");
  const q = await B.botAction("pQuote", { ...base, studentId: "st1", amountMinor: KES(4000) }); assert.ok(q.ok); assert.strictEqual(q.feeMinor, KES(4000)); assert.strictEqual(q.chargeMinor, q.feeMinor + q.parentExtraMinor); assert.ok(q.parentExtraMinor > 0);
  assert.strictEqual(reg.list("feePayments").length, 0, "a quote starts nothing");
});
ok("teacher: own class fees and register only; cannot see other classes or admin data or pay for anyone", async () => {
  seed(); reg.seed("registers/r1", { schoolId: "S1", classCode: "Grade 4A", date: new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 10), locked: true, present: 30, absent: 3, late: 1 });
  const v = await login("0700333444"); const base = { phone: "0700333444", token: v.token, schoolId: "S1" };
  const f = await B.botAction("tClassFees", { ...base, classCode: "Grade 4A" }); assert.strictEqual(f.owing, 1); assert.strictEqual(f.top[0].name, "Amani Wekesa");
  assert.strictEqual((await B.botAction("tClassFees", { ...base, classCode: "Grade 5B" })).code, "FORBIDDEN");
  const a = await B.botAction("tAttendance", { ...base, classCode: "Grade 4A" }); assert.deepStrictEqual([a.marked, a.present, a.absent], [true, 30, 3]);
  for (const act of ["aSummary", "aDefaulters", "aPay", "aStructureSms", "aReceipts"]) assert.strictEqual((await B.botAction(act, { ...base, admissionNo: "1042", payPhone: "0712345678" })).code, "FORBIDDEN", act);
});
ok("admin: summary, defaulters, pay for a parent (STK), structure SMS charged 3x per parent", async () => {
  seed(); reg.seed("feeStructures/S1_2027_T1_Grade-4A", { schoolId: "S1", termKey: "2027_T1", classCode: "Grade 4A", items: [{ id: "i1", name: "Tuition", amountMinor: KES(7000) }], dueAt: Date.UTC(2027, 1, 28), updatedAt: 5 });
  const v = await login("0700111222"); const base = { phone: "0700111222", token: v.token, schoolId: "S1" };
  const lk = await B.botAction("aLookup", { ...base, admissionNo: "1042" }); assert.deepStrictEqual([lk.name, lk.classCode, lk.owedMinor], ["Amani Wekesa", "Grade 4A", KES(10000)]);
  assert.strictEqual((await B.botAction("aLookup", { ...base, admissionNo: "9999" })).code, "STUDENT_NOT_FOUND");
  assert.deepStrictEqual((await B.botAction("aStructures", { ...base, classCode: "Grade 4A" })).terms, ["2027_T1"]);
  const s = await B.botAction("aSummary", base); assert.strictEqual(s.fees.owedMinor, KES(10500));
  assert.strictEqual((await B.botAction("aDefaulters", base)).top[0].name, "Amani Wekesa");
  const p = await B.botAction("aPay", { ...base, admissionNo: "1042", payPhone: "0712999888", amountMinor: KES(2000) }); assert.ok(p.ok, JSON.stringify(p)); assert.strictEqual(p.studentName, "Amani Wekesa");
  assert.strictEqual(reg.read(`feePayments/${p.reference}`).initiatedBy, "admin");
  sms.length = 0; const before = reg.read("users/adm1").messageTokens;
  const r = await B.botAction("aStructureSms", { ...base, classCode: "Grade 4A", termKey: "2027_T1" }); assert.ok(r.ok, JSON.stringify(r)); assert.strictEqual(r.recipients, 1);
  assert.strictEqual(before - reg.read("users/adm1").messageTokens, r.tokens); assert.ok(r.tokens >= 3 && r.tokens % 3 === 0);
  assert.ok(smsTexts()[0].includes("Term 1 fees for Grade 4A are KES 7,000"));
  reg.seed("users/adm1", { ...reg.read("users/adm1"), messageTokens: 1 });
  assert.strictEqual((await B.botAction("aStructureSms", { ...base, classCode: "Grade 4A", termKey: "2027_T1" })).code, "TOKENS");
});

(async () => {
  for (const [name, fn] of queue) { try { await fn(); passed++; console.log("ok   -", name); } catch (e) { failed++; console.log("FAIL -", name, "\n      ", e && e.message ? e.message : e); } }
  console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
})();
