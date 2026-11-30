/* Scheduler hub: cron/slot engine, registry integrity, hub behaviour (pause, retry, dedupe, run-now) and a 14-day
 * simulation proving every job runs exactly as often as its retired Cloud Scheduler job did. No network, no Firebase.
 * Run:  cd functions && npm run build && node test/scheduler-hub.check.js   (exit 1 on failure) */
process.env.GCLOUD_PROJECT = process.env.GCLOUD_PROJECT || "plot-9fd6e";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const lib = (p) => require(path.join(__dirname, "..", "lib", "scheduler", p));
const CRON = lib("cron"), REG = lib("registry"), HUB = lib("hub");

let passed = 0, failed = 0;
const ok = async (name, fn) => { try { await fn(); passed++; console.log("  ✓", name); } catch (e) { failed++; console.error("  ✗", name, "\n", e); } };

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const eat = (y, mo, d, h = 0, mi = 0, s = 0) => Date.UTC(y, mo - 1, d, h - 3, mi, s);   // Nairobi wall clock -> epoch ms
const utc = (y, mo, d, h = 0, mi = 0, s = 0) => Date.UTC(y, mo - 1, d, h, mi, s);
const cronSlot = (expr, now, catchUp = 120, tz = "Africa/Nairobi") => CRON.latestSlot({ kind: "cron", expr, tz }, now, catchUp);
const every = (minutes, offsetMinutes = 0) => ({ kind: "every", minutes, offsetMinutes });

function makeWorld(start, opts = {}) {
  HUB.resetHubMemory();   // the hub keeps per-instance memory; every simulated world starts like a fresh instance
  let t = start;
  const state = new Map(), keys = new Set(), queued = [], cfg = { paused: false, disabled: [], runNow: [] };
  const deps = {
    now: () => t,
    readConfig: async () => ({ paused: cfg.paused, disabled: [...cfg.disabled], runNow: [...cfg.runNow] }),
    readStates: async (ids) => Object.fromEntries(ids.map((id) => [id, state.has(id) ? { ...state.get(id) } : undefined])),
    writeState: async (id, patch) => { state.set(id, { ...(state.get(id) || {}), ...patch }); },
    enqueue: async (job, key) => {
      if (opts.failEnqueue && opts.failEnqueue(job, key, t)) throw new Error("cloud tasks unavailable");
      if (keys.has(key)) return "exists";
      keys.add(key); queued.push({ id: job.id, key, at: t }); return "queued";
    },
    clearRunNow: async (ids) => { cfg.runNow = cfg.runNow.filter((x) => !ids.includes(x)); },
    log: () => {},
  };
  return { deps, state, keys, queued, cfg, at: (x) => { t = x; }, tick: () => HUB.runHubTick(deps) };
}
const count = (w, id) => w.queued.filter((q) => q.id === id).length;

(async () => {
  console.log("cron engine");
  await ok("parses lists, ranges, steps, and day-of-week 7 = Sunday; rejects malformed input", () => {
    const p = CRON.parseCron("0,30 8-10/2 * * 1-5");
    assert.deepStrictEqual([...p.minute.values], [0, 30]); assert.deepStrictEqual([...p.hour.values], [8, 10]); assert.deepStrictEqual([...p.dow.values], [1, 2, 3, 4, 5]);
    assert.deepStrictEqual([...CRON.parseCron("0 0 * * 7").dow.values], [0]);
    assert.deepStrictEqual([...CRON.parseCron("5/20 * * * *").minute.values], [5, 25, 45]);
    for (const bad of ["", "* * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *", "*/0 * * * *", "a b c d e", "5-2 * * * *"]) assert.throws(() => CRON.parseCron(bad), Error, bad);
  });
  await ok("daily 09:00 Nairobi: on time, 90 min late is caught up, 121 min late is skipped", () => {
    assert.strictEqual(cronSlot("0 9 * * *", eat(2026, 11, 28, 9, 0, 30)), eat(2026, 11, 28, 9, 0));
    assert.strictEqual(cronSlot("0 9 * * *", eat(2026, 11, 28, 10, 30)), eat(2026, 11, 28, 9, 0));
    assert.strictEqual(cronSlot("0 9 * * *", eat(2026, 11, 28, 11, 1)), null);
    assert.strictEqual(cronSlot("0 9 * * *", eat(2026, 11, 28, 8, 59)), null);
  });
  await ok("Nairobi is UTC+3: 03:30 Nairobi is 00:30 UTC; the same cron in UTC is three hours earlier", () => {
    assert.strictEqual(cronSlot("30 3 * * *", utc(2026, 11, 28, 0, 30, 5)), utc(2026, 11, 28, 0, 30));
    assert.strictEqual(cronSlot("30 3 * * *", utc(2026, 11, 28, 3, 30, 5), 120, "UTC"), utc(2026, 11, 28, 3, 30));
  });
  await ok("weekly Monday 08:00 (catch-up 720): Monday 2026-11-30 is a Monday, Tuesday morning is too late", () => {
    assert.strictEqual(new Date(eat(2026, 11, 30, 8)).getUTCDay(), 1);
    assert.strictEqual(cronSlot("0 8 * * 1", eat(2026, 11, 30, 8, 0, 20), 720), eat(2026, 11, 30, 8, 0));
    assert.strictEqual(cronSlot("0 8 * * 1", eat(2026, 11, 30, 15, 0), 720), eat(2026, 11, 30, 8, 0));
    assert.strictEqual(cronSlot("0 8 * * 1", eat(2026, 12, 1, 7, 0), 720), null);
    assert.strictEqual(cronSlot("0 8 * * 1", eat(2026, 12, 1, 8, 0), 720), null);   // Tuesday never matches
  });
  await ok("monthly (1st 06:00, 2nd 04:00): only on that day, catch-up 1440 covers the rest of the day", () => {
    assert.strictEqual(cronSlot("0 6 1 * *", eat(2026, 12, 1, 6, 0, 10), 1440), eat(2026, 12, 1, 6, 0));
    assert.strictEqual(cronSlot("0 6 1 * *", eat(2026, 12, 1, 20, 0), 1440), eat(2026, 12, 1, 6, 0));
    assert.strictEqual(cronSlot("0 6 1 * *", eat(2026, 12, 2, 7, 0), 1440), null);
    assert.strictEqual(cronSlot("0 4 2 * *", eat(2026, 12, 2, 4, 0), 1440), eat(2026, 12, 2, 4, 0));
    assert.strictEqual(cronSlot("0 4 2 * *", eat(2026, 12, 15, 4, 0), 1440), null);
  });
  await ok("23:55 anchor may only be 4 minutes late: 23:59 still runs, 00:00 next day is skipped (it would anchor the wrong date)", () => {
    assert.strictEqual(cronSlot("55 23 * * *", eat(2026, 11, 28, 23, 55, 10), 4), eat(2026, 11, 28, 23, 55));
    assert.strictEqual(cronSlot("55 23 * * *", eat(2026, 11, 28, 23, 59, 59), 4), eat(2026, 11, 28, 23, 55));
    assert.strictEqual(cronSlot("55 23 * * *", eat(2026, 11, 29, 0, 0, 10), 4), null);
  });
  await ok("standard cron day rule: day-of-month AND day-of-week both set means EITHER matches", () => {
    const c = CRON.parseCron("0 0 13 * 5");   // the 13th, or any Friday
    const m = (y, mo, d) => CRON.cronMatches(c, utc(y, mo, d, 0, 0), "UTC");
    assert.ok(m(2026, 11, 13));    // Friday the 13th
    assert.ok(m(2026, 11, 20));    // a Friday, not the 13th
    assert.ok(m(2026, 12, 13));    // the 13th, a Sunday
    assert.ok(!m(2026, 11, 18));   // neither
  });
  await ok("interval slots are aligned to the UTC epoch and shifted by the offset", () => {
    assert.strictEqual(CRON.latestSlot(every(30, 15), utc(2026, 11, 28, 10, 44, 59), 0), utc(2026, 11, 28, 10, 15));
    assert.strictEqual(CRON.latestSlot(every(30, 15), utc(2026, 11, 28, 10, 45, 0), 0), utc(2026, 11, 28, 10, 45));
    assert.strictEqual(CRON.latestSlot(every(15), utc(2026, 11, 28, 10, 29, 59), 0), utc(2026, 11, 28, 10, 15));
    assert.strictEqual(CRON.latestSlot(every(360, 35), utc(2026, 11, 28, 12, 34, 0), 0), utc(2026, 11, 28, 6, 35));
    assert.strictEqual(CRON.latestSlot(every(360, 35), utc(2026, 11, 28, 12, 35, 0), 0), utc(2026, 11, 28, 12, 35));
  });
  await ok("cadences the hub cannot hit exactly are rejected up front", () => {
    assert.throws(() => CRON.validateCadence(every(7)), Error);
    assert.throws(() => CRON.validateCadence(every(30, 7)), Error);
    assert.throws(() => CRON.validateCadence(every(30, 30)), Error);
    assert.throws(() => CRON.validateCadence({ kind: "cron", expr: "7 3 * * *", tz: "UTC" }), Error);
    assert.throws(() => CRON.validateCadence({ kind: "cron", expr: "0 3 * * *", tz: "America/New_York" }), Error);
  });

  console.log("registry");
  const EXPECTED_LEGACY = ["reconcileIdentityDuplicates", "reconcileMyChamaIntentsV2", "reconcileMyChamaIntents", "expireBusinessTrials", "crScheduler",
    "lmm_dailySweep", "lmmx_dailySweep", "lmmx_settlementWorker", "lmmx_reconcileDaily", "lmmx_auditAnchor",
    "checkExpiredSubscriptions", "sendSubscriptionReminders", "checkOverdueInvoices", "runDeskSmsSchedules",
    "desk_sweepRequests", "desk_reconcileTickets", "desk_reconcilePayouts", "desk_prepareSupportPayables", "desk_evaluateMilestones", "desk_closeMonth", "desk_autoPayout"];
  await ok("every one of the 21 retired schedules is covered exactly once (nothing dropped, nothing doubled)", () => {
    assert.deepStrictEqual([...REG.JOBS.map((j) => j.legacy).filter(Boolean)].sort(), [...EXPECTED_LEGACY].sort());
    assert.strictEqual(new Set(REG.JOBS.map((j) => j.id)).size, 25);   // 21 cut-over jobs + 4 PMS multi-user jobs (no legacy)
    assert.strictEqual(REG.JOBS.filter((j) => j.legacy).length, 21);
    const owners = REG.JOBS.reduce((a, j) => ({ ...a, [j.owner]: (a[j.owner] || 0) + 1 }), {});
    assert.deepStrictEqual(owners, { PAY: 14, PMS: 4, DESK: 7 });
  });
  await ok("ids are camelCase job… (a Cloud Tasks queue id cannot contain underscores) and every cadence is valid", () => {
    for (const j of REG.JOBS) { assert.match(j.id, /^job[A-Z][A-Za-z0-9]*$/, j.id); CRON.validateCadence(j.at); assert.ok(j.timeoutSeconds >= 15 && j.timeoutSeconds <= 1800, j.id); }
  });
  await ok("cron cadences match the retired schedules exactly (expression and Africa/Nairobi)", () => {
    const want = { jobReconcileIdentityDuplicates: "30 3 * * *", jobExpireBusinessTrials: "0 8 * * 1", jobLmmDailySweep: "0 10 * * *", jobLmmxDailySweep: "0 10 * * *",
      jobLmmxReconcileDaily: "0 23 * * *", jobLmmxAuditAnchor: "55 23 * * *", jobCheckExpiredSubscriptions: "0 8 * * 1", jobSendSubscriptionReminders: "0 9 * * *",
      jobCheckOverdueInvoices: "0 9 * * *", jobDeskPrepareSupportPayables: "0 6 1 * *", jobDeskEvaluateMilestones: "0 3 * * *", jobDeskCloseMonth: "0 4 2 * *", jobDeskAutoPayout: "0 9 * * *" };
    for (const [id, expr] of Object.entries(want)) { const j = REG.jobById(id); assert.deepStrictEqual([j.at.kind, j.at.expr, j.at.tz], ["cron", expr, "Africa/Nairobi"], id); }
    const intervals = { jobReconcileMyChamaIntentsV2: 30, jobReconcileMyChamaIntents: 60, jobCrScheduler: 360, jobLmmxSettlementWorker: 30, jobRunDeskSmsSchedules: 15,
      jobDeskSweepRequests: 30, jobDeskReconcileTickets: 30, jobDeskReconcilePayouts: 30 };
    for (const [id, m] of Object.entries(intervals)) { const j = REG.jobById(id); assert.deepStrictEqual([j.at.kind, j.at.minutes], ["every", m], id); }
    assert.strictEqual(Object.keys(want).length + Object.keys(intervals).length, 21);
  });

  console.log("hub behaviour");
  await ok("first sight only records the slot: nothing runs when the hub is first deployed", async () => {
    const w = makeWorld(eat(2026, 11, 28, 9, 5)); const r = await w.tick();
    assert.strictEqual(w.queued.length, 0); assert.strictEqual(r.initialised.length, REG.JOBS.length, "every job is baselined, even those with no slot nearby");
    assert.strictEqual(w.state.get("jobDeskAutoPayout").lastSlot, eat(2026, 11, 28, 9, 5), "baseline is now: the 09:00 slot that already passed is not run");
    w.at(eat(2026, 11, 29, 9, 0)); await w.tick();
    assert.strictEqual(count(w, "jobDeskAutoPayout"), 1, "its first real run happens at the next 09:00, not a day later");
  });
  await ok("next slot: only the jobs whose slot arrived are queued, once, with the task id <job>-<slot>", async () => {
    const w = makeWorld(eat(2026, 11, 28, 9, 5)); await w.tick();
    w.at(eat(2026, 11, 28, 9, 10)); await w.tick();                   // :10 -> DESK reconcilePayouts (offset 10)
    assert.deepStrictEqual(w.queued.map((q) => q.id), ["jobDeskReconcilePayouts"]);
    assert.strictEqual(w.queued[0].key, `jobDeskReconcilePayouts-${utc(2026, 11, 28, 6, 10)}`);
    w.at(eat(2026, 11, 28, 9, 10, 20)); await w.tick();               // same slot again (jittered tick): nothing new
    assert.strictEqual(w.queued.length, 1);
  });
  await ok("two instances ticking at the same moment cannot double-queue a slot", async () => {
    const w = makeWorld(eat(2026, 11, 28, 9, 5)); await w.tick();
    w.at(eat(2026, 11, 28, 10, 0));
    HUB.resetHubMemory(); await Promise.all([w.tick(), (async () => { HUB.resetHubMemory(); return w.tick(); })()]);
    const per = {}; for (const q of w.queued) per[q.key] = (per[q.key] || 0) + 1;
    assert.ok(Object.values(per).every((n) => n === 1), JSON.stringify(per));
  });
  await ok("a failed enqueue is not marked done: the next tick retries it and it runs once", async () => {
    let fail = true; const w = makeWorld(eat(2026, 11, 28, 8, 55), { failEnqueue: (j) => fail && j.id === "jobDeskAutoPayout" });
    await w.tick(); w.at(eat(2026, 11, 28, 9, 0)); const r1 = await w.tick();
    assert.deepStrictEqual(r1.failed, ["jobDeskAutoPayout"]); assert.strictEqual(count(w, "jobDeskAutoPayout"), 0);
    assert.ok(w.state.get("jobDeskAutoPayout").lastError);
    fail = false; w.at(eat(2026, 11, 28, 9, 5)); await w.tick(); w.at(eat(2026, 11, 28, 9, 10)); await w.tick();
    assert.strictEqual(count(w, "jobDeskAutoPayout"), 1);
  });
  await ok("a daily job that kept failing past its catch-up window is skipped (never replayed hours later)", async () => {
    const w = makeWorld(eat(2026, 11, 28, 8, 55), { failEnqueue: (j) => j.id === "jobDeskAutoPayout" });
    for (let t = eat(2026, 11, 28, 9, 0); t <= eat(2026, 11, 28, 11, 30); t += 5 * MIN) { w.at(t); await w.tick(); }
    assert.strictEqual(count(w, "jobDeskAutoPayout"), 0);
  });
  await ok("an already-enqueued task id counts as success (state advances, no error)", async () => {
    const w = makeWorld(eat(2026, 11, 28, 8, 55)); await w.tick();
    w.keys.add(`jobDeskAutoPayout-${eat(2026, 11, 28, 9, 0)}`);
    w.at(eat(2026, 11, 28, 9, 0)); await w.tick();
    assert.strictEqual(w.state.get("jobDeskAutoPayout").lastAction, "queued:already"); assert.strictEqual(count(w, "jobDeskAutoPayout"), 0);
  });
  await ok("paused: slots are skipped and NOT replayed after resuming", async () => {
    const w = makeWorld(eat(2026, 11, 28, 8, 55)); await w.tick();
    w.cfg.paused = true; w.at(eat(2026, 11, 28, 9, 0)); const r = await w.tick();
    assert.ok(r.paused && r.skipped.includes("jobDeskAutoPayout") && w.queued.length === 0);
    w.cfg.paused = false; w.at(eat(2026, 11, 28, 9, 30)); await w.tick();
    assert.strictEqual(count(w, "jobDeskAutoPayout"), 0, "09:00 slot was skipped while paused, 09:30 must not replay it");
  });
  await ok("disabled job is skipped, others unaffected", async () => {
    const w = makeWorld(eat(2026, 11, 28, 8, 55)); await w.tick(); w.cfg.disabled = ["jobDeskAutoPayout"];
    w.at(eat(2026, 11, 28, 9, 0)); await w.tick();
    assert.strictEqual(count(w, "jobDeskAutoPayout"), 0); assert.strictEqual(count(w, "jobSendSubscriptionReminders"), 1); assert.strictEqual(count(w, "jobCheckOverdueInvoices"), 1);
  });
  await ok("runNow: runs once on the next tick, is removed from the control document, unknown ids are dropped, ignored while paused", async () => {
    const w = makeWorld(eat(2026, 11, 28, 12, 1)); await w.tick();
    w.cfg.runNow = ["jobDeskReconcileTickets", "jobNope"]; w.at(eat(2026, 11, 28, 12, 2)); const r = await w.tick();
    assert.deepStrictEqual(r.ranNow, ["jobDeskReconcileTickets"]); assert.deepStrictEqual(w.cfg.runNow, []);
    w.cfg.paused = true; w.cfg.runNow = ["jobDeskReconcileTickets"]; w.at(eat(2026, 11, 28, 12, 3)); await w.tick();
    assert.strictEqual(count(w, "jobDeskReconcileTickets"), 1); assert.deepStrictEqual(w.cfg.runNow, ["jobDeskReconcileTickets"]);
  });

  console.log("14-day simulation (a tick every 5 minutes with up to 29 s of jitter)");
  await ok("every job runs exactly as often as its retired Cloud Scheduler job did; never twice for one slot", async () => {
    const start = eat(2026, 11, 28, 12, 0), end = start + 14 * DAY;
    const w = makeWorld(start); let seed = 7;
    for (let t = start; t <= end; t += 5 * MIN) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; w.at(t + (seed % 30) * 1000); await w.tick(); }
    const per = {}; for (const q of w.queued) per[q.id] = (per[q.id] || 0) + 1;
    assert.strictEqual(new Set(w.queued.map((q) => q.key)).size, w.queued.length, "a slot was queued twice");
    const expected = (j) => {
      if (j.at.kind === "every") return 14 * (24 * 60 / j.at.minutes);
      if (j.at.expr === "0 8 * * 1" || j.at.expr === "0 7 * * 1") return 2;                         // Mondays 11-30 and 12-07
      if (j.at.expr === "0 6 1 * *" || j.at.expr === "0 4 2 * *") return 1;   // 12-01 and 12-02
      return 14;                                                        // daily
    };
    for (const j of REG.JOBS) assert.strictEqual(per[j.id] || 0, expected(j), `${j.id}: ran ${per[j.id] || 0}, expected ${expected(j)}`);
    const total = Object.values(per).reduce((a, b) => a + b, 0);
    console.log(`    ${REG.JOBS.length} jobs, ${total} runs in 14 days (${(total / 14).toFixed(0)}/day), 1 Cloud Scheduler job`);
  });

  console.log("compiled functions");
  await ok("PAY exposes exactly ONE scheduled function (schedulerHub, every 5 minutes, us-central1); every PAY job is a us-central1 task queue with 1 attempt and 1 at a time", () => {
    const idx = require(path.join(__dirname, "..", "lib", "index.js"));
    const sched = Object.keys(idx).filter((k) => idx[k] && idx[k].__endpoint && idx[k].__endpoint.scheduleTrigger);
    assert.deepStrictEqual(sched, ["schedulerHub"]);
    const e = idx.schedulerHub.__endpoint; assert.strictEqual(e.scheduleTrigger.schedule, "every 5 minutes"); assert.deepStrictEqual(e.region, ["us-central1"]);
    for (const j of REG.JOBS.filter((x) => x.owner === "PAY")) {
      const ep = idx[j.id] && idx[j.id].__endpoint; assert.ok(ep && ep.taskQueueTrigger, `${j.id} is not exported as a task queue function`);
      assert.deepStrictEqual(ep.region, ["us-central1"], j.id); assert.strictEqual(ep.taskQueueTrigger.retryConfig.maxAttempts, 1, j.id);
      assert.strictEqual(ep.taskQueueTrigger.rateLimits.maxConcurrentDispatches, 1, j.id); assert.strictEqual(ep.timeoutSeconds, j.timeoutSeconds, `${j.id} timeout differs from the registry`);
    }
  });
  await ok("no other source file in PAY may create a Cloud Scheduler job", () => {
    const root = path.join(__dirname, "..", "src"); const hits = [];
    (function walk(d) { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (/\.ts$/.test(f.name) && /onSchedule\s*\(|pubsub\.schedule\s*\(/.test(fs.readFileSync(p, "utf8"))) hits.push(path.relative(root, p)); } })(root);
    assert.deepStrictEqual(hits, [path.join("scheduler", "hub.ts")]);
  });

  console.log(`\nscheduler-hub: ${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
})();
