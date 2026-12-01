import { createLogger } from "../../shared/logger.js";
import { nowDate } from "../../shared/time.js";
import { ACTIVE_STATUSES, type JobDoc, type JobStatus } from "../../shared/types.js";
import { getJobsCollection } from "../mongo.js";
import type { NotificationPoster } from "../notifications/poster.js";
import { maxJobAttempts } from "./jobRepo.js";

const log = createLogger("server:leaseReaper");

const REAP_INTERVAL_MS = 60_000; // check every 60s
const GRACE_PERIOD_MS = 5 * 60_000; // 5 min past lease expiry before reaping

let timer: ReturnType<typeof setInterval> | null = null;
let poster: NotificationPoster | null = null;

export function startLeaseReaper(notificationPoster?: NotificationPoster) {
  poster = notificationPoster || null;
  if (timer) return;

  timer = setInterval(reapStaleJobs, REAP_INTERVAL_MS);
  log.info("Lease reaper started", { intervalMs: REAP_INTERVAL_MS, graceMs: GRACE_PERIOD_MS });
}

export function stopLeaseReaper() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

/** One reaper pass (exported for tests). */
export async function reapStaleJobs() {
  try {
    const col = getJobsCollection();
    const now = nowDate();
    const cutoff = new Date(now.getTime() - GRACE_PERIOD_MS);

    const maxAttempts = maxJobAttempts();
    // Stale: lease expired past the grace period, or expired at all once the
    // job has used every attempt (it would never be re-claimed).
    const staleFilter = {
      status: { $in: [...ACTIVE_STATUSES] },
      $or: [
        { lease_expires_at: { $lt: cutoff } },
        { lease_expires_at: { $lt: now }, attempt: { $gte: maxAttempts } },
      ],
    };
    const staleJobs = (await col.find(staleFilter).toArray()) as JobDoc[];

    for (const job of staleJobs) {
      const exhausted = (job.attempt ?? 0) >= maxAttempts;
      const result = await col.findOneAndUpdate(
        { task_id: job.task_id, ...staleFilter },
        {
          $set: {
            status: "FAILED" as JobStatus,
            run_ended_at: now,
            updated_at: now,
            error: exhausted
              ? {
                  code: "TOO_MANY_ATTEMPTS",
                  message: `Job failed after ${job.attempt} attempts: its lease kept expiring (a worker crashed, or a step ran longer than the lease). Raise SOS_LEASE_SECONDS or SOS_JOB_MAX_ATTEMPTS if this is expected.`,
                }
              : {
                  code: "LEASE_EXPIRED",
                  message: `Job reaped: lease expired at ${job.lease_expires_at?.toISOString()} (${Math.round((now.getTime() - (job.lease_expires_at?.getTime() || 0)) / 1000)}s ago). Worker may have crashed.`,
                },
          },
          $push: {
            events: {
              at: now,
              type: "REAPED",
              payload: { reason: exhausted ? "too_many_attempts" : "lease_expired" },
            },
            // biome-ignore lint/suspicious/noExplicitAny: dynamic type
          } as any,
          $unset: { claimed_by: "", lease_expires_at: "" },
        },
        { returnDocument: "after" },
      );

      if (result) {
        log.warn("Reaped stale job", {
          task_id: job.task_id,
          claimed_by: job.claimed_by,
          lease_expired_at: job.lease_expires_at?.toISOString(),
        });

        if (poster) {
          try {
            await poster.postFailed(result);
          } catch {
            /* best-effort */
          }
        }
      }
    }

    if (staleJobs.length > 0) {
      log.info("Lease reaper cycle complete", { reaped: staleJobs.length });
    }
  } catch (err: unknown) {
    log.error("Lease reaper error", { error: (err as Error).message });
  }
}
