# Scheduler hub

One Cloud Scheduler job runs everything. Before: 21 jobs across PAY, PMS and DESK (Cloud Scheduler bills per job that exists,
not per run, about $0.10 each per month after the first 3 per billing account). Now: **1 job** (`schedulerHub`, every 5
minutes, us-central1). Nothing about what any job does changed; only what wakes it up.

```
Cloud Scheduler ── schedulerHub (PAY, every 5 min) ── reads functions/src/scheduler/registry.ts
                        │  which job has a slot that has not run yet?
                        ▼
                 Cloud Tasks queue per job ──► job function (in PAY, PMS or DESK) ── the same code as before
```

* **Where the schedule lives:** `functions/src/scheduler/registry.ts` (PAY). One line per job: cadence, owner repo, catch-up window.
* **Where the code lives:** unchanged, in the repo that owns it. The old `onSchedule(...)` wrapper became `onTaskDispatched(...)`
  (same memory, timeout, secrets, region; handler body untouched) and the function was renamed `job…`.
* **Why renamed:** a function cannot change trigger type in place, and a Cloud Tasks queue id (= function id) cannot contain
  underscores, so `lmm_dailySweep` became `jobLmmDailySweep`, `desk_autoPayout` became `jobDeskAutoPayout`, and so on.
  DESK's loader now publishes `jobDesk*` as well as `desk_*`.
* **Region:** everything is in `us-central1`. Cloud Scheduler and Cloud Tasks are not offered in africa-south1.
* **Time zone:** cron times are Africa/Nairobi, exactly as before (UTC+3, no daylight saving, so no tz database is needed).

## The jobs

| Job function (new) | Repo | Retired function | When |
|---|---|---|---|
| `jobReconcileIdentityDuplicates` | PAY | `reconcileIdentityDuplicates` | daily 03:30 |
| `jobReconcileMyChamaIntentsV2` | PAY | `reconcileMyChamaIntentsV2` | every 30 min (:15 :45) |
| `jobReconcileMyChamaIntents` | PAY | `reconcileMyChamaIntents` | hourly (:25) |
| `jobExpireBusinessTrials` | PAY | `expireBusinessTrials` | Monday 08:00 |
| `jobCrScheduler` | PAY | `crScheduler` | every 6 h (:35 UTC) |
| `jobLmmDailySweep` | PAY | `lmm_dailySweep` | daily 10:00 |
| `jobLmmxDailySweep` | PAY | `lmmx_dailySweep` | daily 10:00 |
| `jobLmmxSettlementWorker` | PAY | `lmmx_settlementWorker` | every 30 min (:20 :50) |
| `jobLmmxReconcileDaily` | PAY | `lmmx_reconcileDaily` | daily 23:00 |
| `jobLmmxAuditAnchor` | PAY | `lmmx_auditAnchor` | daily 23:55 (max 4 min late) |
| `jobCheckExpiredSubscriptions` | PMS | `checkExpiredSubscriptions` | Monday 08:00 |
| `jobSendSubscriptionReminders` | PMS | `sendSubscriptionReminders` | daily 09:00 |
| `jobCheckOverdueInvoices` | PMS | `checkOverdueInvoices` | daily 09:00 |
| `jobRunDeskSmsSchedules` | PMS | `runDeskSmsSchedules` | every 15 min |
| `jobDeskSweepRequests` | DESK | `desk_sweepRequests` | every 30 min (:00 :30) |
| `jobDeskReconcileTickets` | DESK | `desk_reconcileTickets` | every 30 min (:05 :35) |
| `jobDeskReconcilePayouts` | DESK | `desk_reconcilePayouts` | every 30 min (:10 :40) |
| `jobDeskPrepareSupportPayables` | DESK | `desk_prepareSupportPayables` | 1st of month 06:00 |
| `jobDeskEvaluateMilestones` | DESK | `desk_evaluateMilestones` | daily 03:00 |
| `jobDeskCloseMonth` | DESK | `desk_closeMonth` | 2nd of month 04:00 |
| `jobDeskAutoPayout` | DESK | `desk_autoPayout` | daily 09:00 |

The sub-hourly jobs are offset by 5-minute steps so they no longer all start at the same instant.

### PMS multi-user jobs (added with the multi-user release; they replace no old scheduler)

These four have no retired function, so they are not part of the 21-job cutover and `scheduler-cutover.sh` ignores them (it only reads registry lines that carry `legacy:`). Deploy them with the rest of PAY: `bash deploy-batches.PAY.sh jobPmsConflictNag jobPmsSalaryAccrual jobPmsRollup jobPmsStaleInvites`. The hub picks them up on its next tick (first sight only records a baseline).

| Job function | Repo | When | What |
|---|---|---|---|
| `jobPmsConflictNag` | PAY | hourly (:40) | Open sync conflicts: +4 h SMS to the office admin, +24 h escalate to the owner (persistent notification + SMS), +72 h one SMS a day to both. Never resolves anything; the persistent notifications clear only when `pmsResolveConflict` runs. Also resumes property fan-outs that stalled for more than 10 minutes. Needs the `syncConflicts` collection-group index (`status` ascending), see DEPLOY_MULTIUSER.md. |
| `jobPmsSalaryAccrual` | PAY | daily 05:30 | From each member's `payDay` on, posts one `businessExpenses` row `salary:{uid}:{yyyy-mm}` (category `salary`, cost centre office or HO). Deterministic id: re-runs and missed days cannot double-post. |
| `jobPmsRollup` | PAY | nightly 02:30 | Writes `users/{root}/rollups/{yyyy-mm}/{offices,agents}/{id}` for this and last month. Run it now with `runNow: ["jobPmsRollup"]` in `schedulerConfig/hub` (or `bash scripts/scheduler-ctl.sh run jobPmsRollup`). Stops cleanly at about 8 minutes; the next run carries on. |
| `jobPmsStaleInvites` | PAY | Monday 07:00 | Sets `staleInviteAt` on members still `invited` after 14 days, and tells whoever invited them. |

Every job is safe to re-run and safe to skip: pausing the hub or disabling a job loses no data, the next slot catches up.

## Guarantees

* **At most once per slot.** The Cloud Tasks task id is `<job>-<slot>`; two overlapping ticks cannot queue the same slot twice.
* **Never in parallel with itself, never blindly retried.** Each queue runs one task at a time with one attempt, like the old
  scheduler. The next slot (or `run`) runs it again. Money jobs stay idempotent as before.
* **A missed tick is caught up** within the job's catch-up window (default 2 h; weekly 12 h; monthly 24 h; the 23:55 audit anchor 4 min,
  because it stamps today's Nairobi date). Interval jobs coalesce missed slots into one run.
* **First sight never runs a job.** When the hub first sees a job (deploy, or a new registry line) it records "now" as the baseline;
  the job first runs at its next slot. Deploying can never cause a stampede or an out-of-hours payout.
* **A slow or failing job cannot hold up another.** The hub only queues work; it never waits for it.

## Control (no deploy)

```bash
bash scripts/scheduler-ctl.sh status                 # every job: last action, last slot (Nairobi), last error
bash scripts/scheduler-ctl.sh pause                  # stop everything; slots are SKIPPED, not replayed on resume
bash scripts/scheduler-ctl.sh resume
bash scripts/scheduler-ctl.sh disable jobDeskAutoPayout     # skip one job (enable to undo)
bash scripts/scheduler-ctl.sh run jobDeskReconcileTickets   # run once within 5 minutes
```

These edit the Firestore document `schedulerConfig/hub` (`paused`, `disabled[]`, `runNow[]`). Per-job state is in
`schedulerState/<jobId>` (`lastSlot`, `lastAction` = queued / initialised / skipped:paused / skipped:disabled, `lastError`).

## Changing things

* **Change a schedule:** edit its line in `registry.ts`, deploy `schedulerHub` only (`bash deploy-batches.PAY.sh schedulerHub`).
  `npm run build && node test/scheduler-hub.check.js` rejects a cadence the hub cannot hit exactly (minutes must be multiples of 5).
* **Add a job:** write a `job…` function with `onTaskDispatched({ ...JOB_QUEUE, ... }, handler)` in the owning repo (PMS and DESK have
  their own `src/jobQueue.ts`; use a camelCase id, DESK ids must start `jobDesk`), add one line to the registry, deploy the job, then the
  hub. Never use `onSchedule` anywhere else: the test fails if another file creates a Cloud Scheduler job.
* **Retire a job:** remove its registry line and its function, deploy, then `functions:delete` it.

## Tests

`functions/test/scheduler-hub.check.js` simulates 14 days of ticks (with jitter) and asserts every one of the 21 jobs runs exactly as
often as its retired Cloud Scheduler job did, never twice for one slot. It also checks pause/resume, retry, run-now, dedupe, and that PAY
exposes exactly one scheduled function.

## One-time setup and cutover

`bash scripts/scheduler-cutover.sh plan` prints the exact order. In short: `iam` (once), deploy the 21 new job functions, `check`,
`delete-old` (removes the 21 retired functions and their Cloud Scheduler jobs; it refuses unless all 21 replacements exist), deploy
`schedulerHub`, `verify`, then smoke-test with `scheduler-ctl.sh run`. Do it between 10:30 and 22:30 Nairobi time, when no daily job
has a slot. During the few minutes between `delete-old` and deploying `schedulerHub` nothing is scheduled; interval jobs resume at their
next slot.

## Rollback

`scheduler-ctl.sh pause` stops the hub immediately. To go back to per-function schedules: revert the three scheduler commits (PAY, PMS,
DESK), deploy the 21 original function names (each recreates its own Cloud Scheduler job), then delete `schedulerHub` and the `job…`
functions with `firebase functions:delete`.

## Cost

Cloud Scheduler: 1 job (inside the 3 free per billing account). Hub: about 8,600 tiny invocations a month. Cloud Tasks: about 11,000
tasks a month against 1,000,000 free operations. Firestore: one config read per tick plus a few state writes.
