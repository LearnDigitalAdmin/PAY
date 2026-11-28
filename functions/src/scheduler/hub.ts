/**
 * SCHEDULER HUB - the only Cloud Scheduler job in the whole project (see registry.ts for the why).
 *
 * Every 5 minutes: for each job in the registry, find its latest slot; if that slot has not been handled yet, put one
 * task on the job's own Cloud Tasks queue. The task function (in PAY, PMS or DESK) then runs exactly as its old scheduled
 * function did. The hub never runs business logic itself and never waits for a job, so a slow or failing job cannot hold up
 * or break any other.
 *
 * Safety properties:
 *   - A job runs at most once per slot: the Cloud Tasks task id is `<job>-<slot>`, so even two overlapping ticks cannot
 *     enqueue the same slot twice (the second gets "already exists").
 *   - A job that fails to enqueue is retried on the next tick (state is only advanced after a successful enqueue) until the
 *     slot falls outside its catch-up window.
 *   - Each job's queue allows one task at a time and no retries (a job is never run twice in parallel and never re-run
 *     blindly after a failure, exactly like the old scheduler), see the job functions' options.
 *   - First time the hub sees a job it only records "now" as the baseline and does NOT run it, so deploying never causes a
 *     stampede or an out-of-hours run. The job first runs at its next slot (this holds for every job, including daily,
 *     weekly and monthly ones whose slot is hours or days away).
 *   - Pausing (or disabling a job) SKIPS its slots; they are not replayed when you resume.
 *
 * Control document `schedulerConfig/hub` (Firestore, default database), all fields optional:
 *   paused: true            stop everything (slots are skipped, not queued)
 *   disabled: ["jobId"]     skip these jobs
 *   runNow: ["jobId"]       run these once on the next tick (the hub removes them afterwards)
 * State per job: `schedulerState/<jobId>` (lastSlot, lastAction, lastActionAt, lastError).
 */
import * as admin from "firebase-admin";
import { getFunctions } from "firebase-admin/functions";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { DEFAULT_CATCH_UP_MINUTES, JOBS, JOB_REGION, type JobDef } from "./registry";
import { latestSlot } from "./cron";

export interface HubConfig { paused: boolean; disabled: string[]; runNow: string[] }
export interface JobState { lastSlot?: number; lastAction?: string; lastActionAt?: number; lastError?: string | null; lastErrorAt?: number }

export interface HubDeps {
  now(): number;
  readConfig(): Promise<HubConfig>;
  readStates(ids: string[]): Promise<Record<string, JobState | undefined>>;
  writeState(id: string, patch: JobState): Promise<void>;
  /** Puts the task on the job's queue. Resolves "exists" when a task with this key was already enqueued. */
  enqueue(job: JobDef, key: string): Promise<"queued" | "exists">;
  clearRunNow(ids: string[]): Promise<void>;
  log(message: string, extra?: unknown): void;
}

export interface TickResult { queued: string[]; skipped: string[]; initialised: string[]; failed: string[]; ranNow: string[]; paused: boolean }

/** Per-instance memory of the newest slot already handled, so a warm instance does not re-read Firestore for settled jobs. */
const SEEN = new Map<string, number>();
export const resetHubMemory = (): void => SEEN.clear();

export async function runHubTick(deps: HubDeps, jobs: JobDef[] = JOBS): Promise<TickResult> {
  const now = deps.now();
  const out: TickResult = { queued: [], skipped: [], initialised: [], failed: [], ranNow: [], paused: false };
  const cfg = await deps.readConfig();
  out.paused = cfg.paused;
  const disabled = new Set(cfg.disabled);

  // 1) which jobs need a look? A job needs one when this instance has never seen it (cold start) or when a newer slot has
  //    arrived since the last one handled here. Settled jobs cost no Firestore read on a warm instance.
  const slots = new Map<string, number | null>();
  const toRead: JobDef[] = [];
  for (const job of jobs) {
    const slot = latestSlot(job.at, now, job.catchUpMinutes ?? DEFAULT_CATCH_UP_MINUTES);
    slots.set(job.id, slot);
    const seen = SEEN.get(job.id);
    if (seen === undefined || (slot !== null && seen < slot)) toRead.push(job);
  }

  // 2) compare with the stored state (one batched read)
  if (toRead.length > 0) {
    const states = await deps.readStates(toRead.map((j) => j.id));
    for (const job of toRead) {
      const st = states[job.id];
      const slot = slots.get(job.id) ?? null;
      try {
        if (typeof st?.lastSlot !== "number") {
          // Never seen before (the hub was just deployed, or this job was just added to the registry). Baseline = now: every
          // slot up to this moment counts as handled, so nothing stale runs, and the job first runs at its NEXT slot. This is
          // done for every job on first sight, not only for jobs that happen to have a slot in their catch-up window,
          // otherwise a daily/weekly/monthly job would swallow its first real run as "first sight".
          await deps.writeState(job.id, { lastSlot: now, lastAction: "initialised", lastActionAt: now });
          out.initialised.push(job.id);
          SEEN.set(job.id, now);
        } else if (slot === null || st.lastSlot >= slot) {
          SEEN.set(job.id, Math.max(st.lastSlot, slot ?? 0));      // nothing new for this job (settled, or handled by another tick)
        } else if (cfg.paused || disabled.has(job.id)) {
          await deps.writeState(job.id, { lastSlot: slot, lastAction: cfg.paused ? "skipped:paused" : "skipped:disabled", lastActionAt: now });
          out.skipped.push(job.id);
          SEEN.set(job.id, slot);
        } else {
          const r = await deps.enqueue(job, `${job.id}-${slot}`);
          await deps.writeState(job.id, { lastSlot: slot, lastAction: r === "queued" ? "queued" : "queued:already", lastActionAt: now, lastError: null });
          out.queued.push(job.id);
          SEEN.set(job.id, slot);
        }
      } catch (e) {
        // Not advanced: the next tick tries again while the slot is still inside its catch-up window.
        out.failed.push(job.id);
        deps.log(`schedulerHub: ${job.id} not handled: ${(e as Error).message}`);
        await deps.writeState(job.id, { lastError: String((e as Error).message).slice(0, 300), lastErrorAt: now }).catch(() => undefined);
      }
    }
  }

  // 3) "run now" requests from the control document (ignored while paused)
  if (cfg.runNow.length > 0) {
    if (cfg.paused) {
      deps.log("schedulerHub: paused, runNow requests ignored");
    } else {
      const done: string[] = [];
      for (const id of cfg.runNow) {
        const job = jobs.find((j) => j.id === id);
        if (!job) { deps.log(`schedulerHub: runNow "${id}" is not a known job`); done.push(id); continue; }
        try { await deps.enqueue(job, `${job.id}-now-${now}`); out.ranNow.push(id); done.push(id); }
        catch (e) { deps.log(`schedulerHub: runNow ${id} failed: ${(e as Error).message}`); }
      }
      if (done.length > 0) await deps.clearRunNow(done);
    }
  }
  return out;
}

// ----------------------------------------------------------------------------------------------------------------- real wiring
const CONFIG_DOC = "schedulerConfig/hub";
const STATE_COL = "schedulerState";

function db(): admin.firestore.Firestore {
  if (!admin.apps.length) admin.initializeApp();
  return admin.firestore();
}

export function realDeps(): HubDeps {
  return {
    now: () => Date.now(),
    async readConfig() {
      const d = (await db().doc(CONFIG_DOC).get()).data() ?? {};
      const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
      return { paused: d.paused === true, disabled: strs(d.disabled), runNow: strs(d.runNow) };
    },
    async readStates(ids) {
      const refs = ids.map((id) => db().collection(STATE_COL).doc(id));
      const snaps = await db().getAll(...refs);
      const out: Record<string, JobState | undefined> = {};
      snaps.forEach((s, i) => { out[ids[i]] = s.exists ? (s.data() as JobState) : undefined; });
      return out;
    },
    async writeState(id, patch) {
      await db().collection(STATE_COL).doc(id).set(patch, { merge: true });
    },
    async enqueue(job, key) {
      if (!admin.apps.length) admin.initializeApp();
      const queue = getFunctions(admin.app()).taskQueue(`locations/${JOB_REGION}/functions/${job.id}`);
      try {
        // dispatchDeadlineSeconds must be at least the function's own timeout (Cloud Tasks accepts 15-1800).
        await queue.enqueue({ job: job.id, key }, { id: key, dispatchDeadlineSeconds: Math.min(1800, Math.max(30, job.timeoutSeconds + 30)) });
        return "queued";
      } catch (e) {
        if (String((e as { code?: unknown }).code ?? "").endsWith("task-already-exists")) return "exists";
        throw e;
      }
    },
    async clearRunNow(ids) {
      await db().doc(CONFIG_DOC).set({ runNow: admin.firestore.FieldValue.arrayRemove(...ids) }, { merge: true });
    },
    log: (m, extra) => console.log(m, extra ?? ""),
  };
}

/** The ONLY scheduled function: one Cloud Scheduler job for the whole project. maxInstances 1 = ticks never overlap. */
export const schedulerHub = onSchedule(
  { schedule: "every 5 minutes", timeZone: "UTC", region: JOB_REGION, memory: "256MiB", timeoutSeconds: 120, maxInstances: 1, retryCount: 0 },
  async () => {
    const r = await runHubTick(realDeps());
    if (r.queued.length || r.failed.length || r.ranNow.length || r.initialised.length || r.skipped.length || r.paused) {
      console.log(`schedulerHub: ${JSON.stringify(r)}`);
    }
  },
);
