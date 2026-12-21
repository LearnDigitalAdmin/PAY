/**
 * SCHEDULER REGISTRY - the one place that says what runs when, for PAY, PMS and DESK.
 *
 * Cloud Scheduler bills per JOB that exists (not per run), so the three repos now share ONE job: `schedulerHub`
 * (hub.ts), ticking every 5 minutes. Each tick it reads this list, works out which jobs have a slot that has not run yet,
 * and puts a task on that job's own Cloud Tasks queue. Every job below is a task-queue function (`job...`) that lives in
 * the repo that owns its code and keeps its own memory, timeout, secrets and region. Nothing about WHAT a job does changed.
 *
 *   - To change a schedule: edit it here and deploy PAY (nothing else).
 *   - To pause / disable / run a job now: write the control document, no deploy (see docs/scheduler/HUB.md).
 *   - Adding a job: write the task-queue function in the owning repo, add one line here.
 *
 * Cloud Scheduler is not offered in africa-south1, so the hub and every job function stay in us-central1.
 * Cron times are Africa/Nairobi, exactly as the retired scheduled functions had them.
 */
import { type Cadence, type TimeZoneId } from "./cron";

export const JOB_REGION = "us-central1";

export type JobOwner = "PAY" | "PMS" | "DESK";

export interface JobDef {
  /** Task-queue function id. camelCase on purpose: a Cloud Tasks queue id cannot contain underscores. */
  id: string;
  /** The retired scheduled function this replaces (its old Cloud Scheduler job is deleted in the cutover). Absent for jobs that never had a legacy scheduler (PMS multi-user). */
  legacy?: string;
  /** Repo that contains the function. */
  owner: JobOwner;
  at: Cadence;
  /** Cron only: how late (minutes) a missed slot may still be run. Default 120. Intervals coalesce missed slots into one run. */
  catchUpMinutes?: number;
  /** The function's own timeoutSeconds (the Cloud Tasks dispatch deadline is derived from it). */
  timeoutSeconds: number;
  what: string;
}

const every = (minutes: number, offsetMinutes = 0): Cadence => ({ kind: "every", minutes, offsetMinutes });
const cron = (expr: string, tz: TimeZoneId = "Africa/Nairobi"): Cadence => ({ kind: "cron", expr, tz });

export const DEFAULT_CATCH_UP_MINUTES = 120;
/** A control-document `runNow` entry or a task id must be one of these. */
export const JOBS: JobDef[] = [
  // ---- PAY ---------------------------------------------------------------------------------------------------------------
  { id: "jobReconcileIdentityDuplicates", legacy: "reconcileIdentityDuplicates", owner: "PAY", at: cron("30 3 * * *"), timeoutSeconds: 540,
    what: "daily 03:30: link accounts that share an ID, end duplicate trials" },
  { id: "jobReconcileMyChamaIntentsV2", legacy: "reconcileMyChamaIntentsV2", owner: "PAY", at: every(30, 15), timeoutSeconds: 300,
    what: "every 30 min: verify pending MyChama payment intents with Paystack (new key, after cutover)" },
  { id: "jobReconcileMyChamaIntents", legacy: "reconcileMyChamaIntents", owner: "PAY", at: every(60, 25), timeoutSeconds: 300,
    what: "hourly: legacy MyChama intent sweep (old key), kept until its deletion per docs/mychama/cutover.md" },
  { id: "jobExpireBusinessTrials", legacy: "expireBusinessTrials", owner: "PAY", at: cron("0 8 * * 1"), catchUpMinutes: 720, timeoutSeconds: 300,
    what: "Monday 08:00: downgrade expired business trials to free" },
  { id: "jobCrScheduler", legacy: "crScheduler", owner: "PAY", at: every(360, 35), timeoutSeconds: 540,
    what: "every 6 h: compliance reports for landlords still waiting (2 GiB, stops on its own after the 20th)" },
  { id: "jobCreditDaily", owner: "PAY", at: cron("30 1 * * *"), timeoutSeconds: 540,
    what: "daily 04:30 Nairobi: re-score credit profiles that have overdue rent (unpaid rent ages without any transaction)" },
  { id: "jobCreditBackfill", owner: "PAY", at: every(10, 3), timeoutSeconds: 540,
    what: "every 10 min: copy existing invoices into the credit ledger until done, then returns at once" },
  { id: "jobLmmDailySweep", legacy: "lmm_dailySweep", owner: "PAY", at: cron("0 10 * * *"), timeoutSeconds: 540,
    what: "daily 10:00: Lipa Mos Mos payouts, reminders, expiry" },
  { id: "jobLmmxDailySweep", legacy: "lmmx_dailySweep", owner: "PAY", at: cron("0 10 * * *"), timeoutSeconds: 540,
    what: "daily 10:00: Lipa Mdogo Mdogo cycle sweep" },
  { id: "jobLmmxSettlementWorker", legacy: "lmmx_settlementWorker", owner: "PAY", at: every(30, 20), timeoutSeconds: 300,
    what: "every 30 min: settle funded cycles to landlords" },
  { id: "jobLmmxReconcileDaily", legacy: "lmmx_reconcileDaily", owner: "PAY", at: cron("0 23 * * *"), timeoutSeconds: 300,
    what: "daily 23:00: check every live cycle adds up and Paystack holds what is owed" },
  // The anchor is stamped with the Nairobi DATE it runs on, so a late run after midnight would anchor the wrong day:
  // it may only be 4 minutes late (23:55-23:59) and is otherwise skipped, as Cloud Scheduler would have skipped it.
  { id: "jobLmmxAuditAnchor", legacy: "lmmx_auditAnchor", owner: "PAY", at: cron("55 23 * * *"), catchUpMinutes: 4, timeoutSeconds: 120,
    what: "daily 23:55: record the audit-chain head for the day" },

  // ---- PMS multi-user (new; no legacy scheduler, so no `legacy:` and not part of the 21-job cutover) ------------------------
  { id: "jobPmsConflictNag", owner: "PAY", at: every(60, 40), timeoutSeconds: 540,
    what: "hourly: nag ladder for open sync conflicts (+4h SMS admin, +24h escalate owner, +72h daily); resumes stalled property fan-outs" },
  { id: "jobPmsSalaryAccrual", owner: "PAY", at: cron("30 5 * * *"), timeoutSeconds: 540,
    what: "daily 05:30: post salary expense rows on each member's pay day (idempotent per member and month)" },
  { id: "jobPmsRollup", owner: "PAY", at: cron("30 2 * * *"), timeoutSeconds: 540,
    what: "nightly 02:30 (or runNow): per-office and per-agent rollups for this and last month" },
  { id: "jobLeaseReminders", owner: "PAY", at: cron("0 8 * * *"), catchUpMinutes: 720, timeoutSeconds: 540,
    what: "daily 08:00: expire ended leases; SMS tenant + agent/landlord at 60/30/7 days (idempotent per threshold)" },
  { id: "jobLandlordPayouts", owner: "PAY", at: cron("0 10 * * *"), catchUpMinutes: 720, timeoutSeconds: 540,
    what: "daily 10:00: remit collected rent to landlords in Agency Collection mode on their settlement rule (idempotent per ledger entry)" },
  { id: "jobSchoolFeeNotify", owner: "PAY", at: every(10, 5), timeoutSeconds: 300,
    what: "every 10 min: send school-fee receipt / alert SMS that were waiting for message tokens" },
  { id: "jobPmsStaleInvites", owner: "PAY", at: cron("0 7 * * 1"), catchUpMinutes: 720, timeoutSeconds: 300,
    what: "Monday 07:00: flag invites never activated after 14 days" },

  // ---- PMS ---------------------------------------------------------------------------------------------------------------
  { id: "jobCheckExpiredSubscriptions", legacy: "checkExpiredSubscriptions", owner: "PMS", at: cron("0 8 * * 1"), catchUpMinutes: 720, timeoutSeconds: 60,
    what: "Monday 08:00: weekly subscription expiry check" },
  { id: "jobSendSubscriptionReminders", legacy: "sendSubscriptionReminders", owner: "PMS", at: cron("0 9 * * *"), timeoutSeconds: 60,
    what: "daily 09:00: subscription expiry reminders" },
  { id: "jobCheckOverdueInvoices", legacy: "checkOverdueInvoices", owner: "PMS", at: cron("0 9 * * *"), timeoutSeconds: 60,
    what: "daily 09:00: mark overdue invoices" },
  { id: "jobRunDeskSmsSchedules", legacy: "runDeskSmsSchedules", owner: "PMS", at: every(15), timeoutSeconds: 540,
    what: "every 15 min: send due desk SMS schedules, purge expired export files" },

  // ---- DESK --------------------------------------------------------------------------------------------------------------
  { id: "jobDeskSweepRequests", legacy: "desk_sweepRequests", owner: "DESK", at: every(30, 0), timeoutSeconds: 300,
    what: "every 30 min: pull product outboxes, push public config, retry write-backs" },
  { id: "jobDeskReconcileTickets", legacy: "desk_reconcileTickets", owner: "DESK", at: every(30, 5), timeoutSeconds: 300,
    what: "every 30 min: verify awaiting tickets, expire dead ones" },
  { id: "jobDeskReconcilePayouts", legacy: "desk_reconcilePayouts", owner: "DESK", at: every(30, 10), timeoutSeconds: 300,
    what: "every 30 min: settle processing payouts against Paystack" },
  { id: "jobDeskPrepareSupportPayables", legacy: "desk_prepareSupportPayables", owner: "DESK", at: cron("0 6 1 * *"), catchUpMinutes: 1440, timeoutSeconds: 540,
    what: "1st of the month 06:00: one payable support row per desk (moves no money)" },
  { id: "jobDeskEvaluateMilestones", legacy: "desk_evaluateMilestones", owner: "DESK", at: cron("0 3 * * *"), timeoutSeconds: 540,
    what: "daily 03:00: milestone bonuses (never pays out)" },
  { id: "jobDeskCloseMonth", legacy: "desk_closeMonth", owner: "DESK", at: cron("0 4 2 * *"), catchUpMinutes: 1440, timeoutSeconds: 540,
    what: "2nd of the month 04:00: close last month (safe to re-run)" },
  { id: "jobDeskAutoPayout", legacy: "desk_autoPayout", owner: "DESK", at: cron("0 9 * * *"), timeoutSeconds: 540,
    what: "daily 09:00: pay payable network rows by Paystack transfer within the daily cap" },
];

export const jobById = (id: string): JobDef | undefined => JOBS.find((j) => j.id === id);
