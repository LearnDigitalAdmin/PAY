/* Negotiated (custom-plan) platform fee. Run:  cd functions && npm run build && node test/desk-custom-fee.check.js */
const assert = require("assert");
const path = require("path");
const { accountConveniencePct, rentFees } = require(path.join(__dirname, "..", "lib", "desk", "rentFees"));

assert.strictEqual(accountConveniencePct({ tier: "custom", customPlatformPct: 1.25 }), 1.25);
assert.strictEqual(accountConveniencePct({ tier: "Custom", customPlatformPct: 0 }), 0);
assert.strictEqual(accountConveniencePct({ tier: "pro", customPlatformPct: 0.01 }), 0.25, "only a custom plan may carry a custom cut");
for (const bad of [5.01, -1, 1.234, "1", null, undefined, NaN]) assert.strictEqual(accountConveniencePct({ tier: "custom", customPlatformPct: bad }), 0.75, `invalid ${String(bad)} falls back to the free rate`);
const f = rentFees(10_000_00, "custom", 1.25);
assert.strictEqual(f.conveniencePct, 1.25); assert.strictEqual(f.convenienceMinor, 12_500);
assert.strictEqual(rentFees(10_000_00, "pro").conveniencePct, 0.25);
console.log("desk-custom-fee: ok");
