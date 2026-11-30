#!/usr/bin/env node
/**
 * One-off, safe to re-run: sets users/{root}/idCounters/{property,unit,tenant,invoice} for EVERY existing account to
 * max(existing cloud id) + 1, never below the old per-device range starts and never lowering a counter that already moved.
 * Run it after the PAY functions are deployed and BEFORE the desk delegate goes live (the delegate refuses to create properties or
 * invoices on an account whose counters are behind its data, which is the safe failure).
 *
 *   cd functions && npm run build
 *   GOOGLE_APPLICATION_CREDENTIALS=sa.json node scripts/pms-init-counters.js --dry-run     # list accounts only
 *   GOOGLE_APPLICATION_CREDENTIALS=sa.json node scripts/pms-init-counters.js               # all accounts
 *   GOOGLE_APPLICATION_CREDENTIALS=sa.json node scripts/pms-init-counters.js --root 12345678
 */
const admin = require("firebase-admin");
const { initCounters } = require("../lib/pmsMultiUser/leases");

(async () => {
  const dry = process.argv.includes("--dry-run");
  const only = process.argv.includes("--root") ? process.argv[process.argv.indexOf("--root") + 1] : null;
  if (!admin.apps.length) admin.initializeApp({ projectId: process.env.GCLOUD_PROJECT || "plot-9fd6e" });
  const db = admin.firestore();
  const ids = only ? [only] : (await db.collection("users").select().get()).docs.map((d) => d.id);
  console.log(`${ids.length} account(s)${dry ? " (dry run)" : ""}`);
  let ok = 0, failed = 0;
  for (const id of ids) {
    if (dry) { console.log(" ", id); continue; }
    try { const c = await initCounters(db, id); ok++; console.log(`  ${id}: property ${c.property}, unit ${c.unit}, tenant ${c.tenant}, invoice ${c.invoice}`); }
    catch (e) { failed++; console.error(`  ${id}: FAILED ${e.message}`); }
  }
  console.log(`done: ${ok} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
