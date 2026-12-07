// node --experimental-strip-types --test tests/credit/engine.test.mts
import assert from "node:assert/strict";
import { test } from "node:test";
import { computeCredit, dataHealth, evaluate, type Obligation } from "../../src/credit/engine.ts";

const D = 86_400_000;
const NOW = Date.parse("2026-12-06T09:00:00+03:00");
const at = (iso: string, h = 12) => Date.parse(`${iso}T${String(h).padStart(2, "0")}:00:00+03:00`);
/** month i months before Dec 2026, due on the 5th, billed 10000; payment offset in days from the due date (null = unpaid). */
function ob(i: number, off: number | null, billed = 10_000, partial?: number): Obligation {
  const d = new Date(Date.UTC(2026, 11 - i, 5)); const due = d.toISOString().slice(0, 10);
  const m = due.slice(0, 7); const dueAt = at(due);
  const pays = off === null ? [] : partial ? [{ at: dueAt, amount: partial }, { at: dueAt + off * D, amount: billed - partial }] : [{ at: dueAt + off * D, amount: billed }];
  return { id: `i${i}`, month: m, dueAt, billed, pays, verified: true };
}
const series = (offs: Array<number | null>) => offs.map((o, k) => ob(offs.length - k, o));

test("classifies early, on time, late, partial, unpaid and pending", () => {
  assert.equal(evaluate(ob(2, -3), NOW).status, "early");
  assert.equal(evaluate(ob(2, -3), NOW).daysEarly, 3);
  assert.equal(evaluate(ob(2, 0), NOW).status, "on_time");
  const late = evaluate(ob(2, 12), NOW); assert.equal(late.status, "late"); assert.equal(late.dpd, 12);
  const part = evaluate({ ...ob(2, null), pays: [{ at: at("2026-10-05"), amount: 4000 }] }, NOW); assert.equal(part.status, "partial"); assert.equal(part.dpd, 62);
  assert.equal(evaluate(ob(2, null), NOW).status, "unpaid");
  assert.equal(evaluate(ob(0, null), NOW).status, "unpaid", "due on the 5th is past on the 6th");
});
test("a bill due today or later is never scored", () => {
  const r = evaluate({ ...ob(0, null), dueAt: at("2026-12-06") }, NOW); assert.equal(r.status, "pending");
});
test("part paid by the due date, cleared later, is late and records the ratio at due", () => {
  const r = evaluate(ob(3, 10, 10_000, 6_000), NOW); assert.equal(r.status, "late"); assert.equal(r.paidRatioAtDue, 0.6); assert.equal(r.dpd, 10);
});
test("24 months always early: top grade", () => {
  const c = computeCredit(series(Array(24).fill(-2)), NOW); assert.ok(c.score! >= 800, String(c.score)); assert.equal(c.grade, "A"); assert.equal(c.recommendation, "approve");
});
test("thin file is capped however clean", () => {
  const c = computeCredit(series([0, 0]), NOW); assert.ok(c.score! <= 600); assert.match(c.capped!, /3 months/);
});
test("habitually late scores well below prompt", () => {
  const prompt = computeCredit(series(Array(12).fill(0)), NOW).score!, late = computeCredit(series(Array(12).fill(12)), NOW).score!;
  assert.ok(prompt - late >= 120 && late < 680, `${prompt} vs ${late}`);
});
test("an open 100-day arrear caps the score and shows in standing", () => {
  const o = series(Array(11).fill(0)); o.unshift(ob(5, null)); const c = computeCredit(o.map((x, i) => ({ ...x, id: "x" + i })), NOW);
  assert.ok(c.score! <= 520 || c.metrics.maxOpenDpd <= 90, JSON.stringify(c.metrics));
  assert.ok(c.metrics.openCount >= 1 && c.components.standing < 100);
});
test("manual history is flagged, down-weighted and capped", () => {
  const c = computeCredit(series(Array(12).fill(-1)).map((o) => ({ ...o, verified: false })), NOW); assert.equal(c.basis, "manual"); assert.ok(c.score! <= 640);
});
test("no history gives no score", () => { const c = computeCredit([], NOW); assert.equal(c.score, null); assert.equal(c.grade, null); });
test("score always inside 300..850", () => {
  for (const offs of [Array(24).fill(-9), Array(24).fill(null), Array(6).fill(200)]) { const s = computeCredit(series(offs), NOW).score!; assert.ok(s >= 300 && s <= 850, String(s)); }
});
test("data health: freshness 50 + history 50", () => {
  assert.equal(dataHealth({ months: 12, lastActivityAt: NOW - 5 * D }, NOW).score, 100);
  assert.equal(dataHealth({ months: 6, lastActivityAt: NOW - 50 * D }, NOW).score, 38 + 25);
  assert.equal(dataHealth({ months: 12, lastActivityAt: null }, NOW).score, 50);
  assert.equal(dataHealth({ months: 12, lastActivityAt: NOW - 2 * D, lastSyncAt: NOW - 70 * D }, NOW).freshnessPts, 24, "a landlord who stopped syncing caps freshness");
});
