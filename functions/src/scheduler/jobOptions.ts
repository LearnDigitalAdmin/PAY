/**
 * Options every PAY job function shares (PMS and DESK repeat these three lines in their own job functions).
 *   region                      us-central1: Cloud Scheduler / Cloud Tasks are not offered in africa-south1.
 *   retryConfig.maxAttempts 1   a failed run is NOT retried blindly (the old scheduled functions did not retry either);
 *                               the next slot, or `runNow`, runs it again. Money jobs are idempotent but never double-fire.
 *   rateLimits.maxConcurrent 1  the queue never runs two copies of the same job at once, even if one outlives its interval.
 */
import { JOB_REGION } from "./registry";

export const JOB_QUEUE = {
  region: JOB_REGION,
  retryConfig: { maxAttempts: 1 },
  rateLimits: { maxConcurrentDispatches: 1 },
} as const;
