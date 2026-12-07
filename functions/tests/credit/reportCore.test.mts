// node --experimental-strip-types --test tests/credit/reportCore.test.mts
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { canonical, maskName, parseAnyCode, reportCode, signReport, type ReportFacts } from "../../src/credit/reportCore.ts";

const f: ReportFacts = { v: 1, type: "tenant", orderId: "0123456789abcdef", subjectRef: "abcdef0123456789", score: 712, grade: "B", risk: "low", health: 88, months: 14,
  asOf: "2026-12-06T06:00:00.000Z", issuedAt: "2026-12-06T06:01:00.000Z", validUntil: "2027-01-05T06:01:00.000Z", model: "PYS-2.0", basis: "platform", nameMasked: "Grace W. O.", idLast: "678" };

test("codes carry the type prefix and are stable", () => {
  const c = reportCode("k", f); assert.match(c, /^PYC-[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
  assert.equal(c, reportCode("k", f)); assert.match(reportCode("k", { ...f, type: "screening" }), /^PYS-/);
});
test("any changed fact changes both signature and code", () => {
  for (const g of [{ score: 713 }, { grade: "A" }, { validUntil: "2027-02-05T06:01:00.000Z" }, { idLast: "679" }, { health: 89 }]) {
    assert.notEqual(signReport("k", { ...f, ...g }), signReport("k", f)); assert.notEqual(reportCode("k", { ...f, ...g }), reportCode("k", f));
  }
  assert.notEqual(signReport("k2", f), signReport("k", f));
});
test("parseAnyCode: prefixes, bare codes, junk", () => {
  assert.deepEqual(parseAnyCode("pyc 4qzj 8jmy fhnj"), { kind: "PYC", code: "PYC-4QZJ-8JMY-FHNJ" });
  assert.deepEqual(parseAnyCode("PYS-4QZJ-8JMY-FHNJ"), { kind: "PYS", code: "PYS-4QZJ-8JMY-FHNJ" });
  assert.deepEqual(parseAnyCode("4QZJ8JMYFHNJ"), { kind: "bare", code: "4QZJ-8JMY-FHNJ" });
  assert.equal(parseAnyCode("PYC-0OIL-8JMY-FHNJ"), null); assert.equal(parseAnyCode("hello"), null);
});
test("maskName keeps the first name only", () => { assert.equal(maskName("Grace Wanjiku Otieno"), "Grace W. O."); assert.equal(maskName("  "), "Tenant"); });
const PMS_CORE = "../../PMS/whatsapp/src/receipts/creditCore.ts", PMS_ENGINE = "../../PMS/src/services/screening/creditEngine.ts";
// only meaningful when the repos are checked out side by side; skipped otherwise
test("the PMS verifier uses an identical copy of this file", { skip: !existsSync(PMS_CORE) }, () => {
  const body = (p: string) => { const t = readFileSync(p, "utf8"); return t.slice(t.indexOf("export type ReportType")); };
  assert.equal(body("src/credit/reportCore.ts"), body(PMS_CORE));
});
test("the PMS app uses an identical copy of the scoring engine", { skip: !existsSync(PMS_ENGINE) }, () => {
  const body = (p: string) => { const t = readFileSync(p, "utf8"); return t.slice(t.indexOf("export const MODEL_VERSION")); };
  assert.equal(body("src/credit/engine.ts"), body(PMS_ENGINE));
});
test("canonical form is fixed-order", () => { assert.equal(canonical(f).startsWith('[1,"tenant","0123456789abcdef"'), true); });
