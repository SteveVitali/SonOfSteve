/**
 * GitHubSyncService — the main orchestrator.
 *
 * Runs a priority-queue loop that:
 * 1. Hot-syncs open PRs on a fast cadence (Tier 1)
 * 2. Backfills historical chunks continuously until 100% (Tier 3)
 * 3. Warm-syncs org/team membership (Tier 2)
 * 4. Rebuilds contribution aggregations periodically
 *
 * Respects rate limits and gracefully shuts down.
 */

import { createLogger } from "../../shared/logger.js";
import { buildChunkDocId, getAllChunks, MS_PER_DAY, parseChunkConfig } from "./chunks.js";
import { rebuildContributions } from "./contributionSyncer.js";
import type { ResolvedGitHubConfig } from "./githubConfig.js";
import { resolveGitHubConfig } from "./githubConfig.js";
import {
  getChunkStats,
  getIncompleteChunks,
  getSyncChunk,
  getSyncChunksCollection,
  getSyncCursor,
  getTaskLastRunTimestamps,
  resetStaleInProgressChunks,
  setSyncCursor,
  setTaskLastRun,
  upsertSyncChunk,
} from "./githubRepo.js";
import { getRateLimitBudget } from "./octokitClient.js";
import { syncOrg } from "./orgSyncer.js";
import { syncChunk, syncOpenPrs } from "./prSyncer.js";
import { writeSyncLog } from "./syncEventLog.js";

const log = createLogger("github:syncService");

/**
 * Compute when a task should next run based on its persisted last-run timestamp.
 * If no timestamp exists (first boot), run immediately.
 * If the interval hasn't elapsed since lastRun, wait the remainder.
 * If the interval has already elapsed, run immediately.
 */
export function computeNextRunAt(lastRun: Date | undefined, intervalMs: number): Date {
  if (!lastRun) return new Date();
  const nextAt = lastRun.getTime() + intervalMs;
  return new Date(Math.max(nextAt, Date.now()));
}

interface SyncTask {
  id: string;
  type: "hot-prs" | "backfill-chunk" | "org-sync" | "contributions";
  priority: 1 | 2 | 3;
  nextRunAt: Date;
  intervalMs: number;
  lastRunAt?: Date;
}

export class GitHubSyncService {
  private running = false;
  /** Set while start() sets up, so concurrent calls share one start and one loop. */
  private starting: Promise<void> | null = null;
  private loopHandle: ReturnType<typeof setTimeout> | null = null;
  private tasks: SyncTask[] = [];
  private activeTask: { type: string; started_at: Date } | null = null;
  /** The org the tasks and backfill chunks were set up for (lowercase). */
  private org = "";

  /** Start the loop if the config allows it. A running or starting service is left alone. */
  start(): Promise<void> {
    if (this.running) return Promise.resolve();
    this.starting ??= this.startLoop().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  /**
   * Catch up with saved settings: start the service if it isn't running and
   * now can (an org set in the UI after a boot without one, or sync switched
   * back on). Switching sync off needs nothing here: the loop idles while
   * it's off (see runTask).
   */
  async reconcile(): Promise<void> {
    if (this.running) return;
    const config = await resolveGitHubConfig();
    if (config.token && config.syncEnabled) await this.start();
  }

  private async startLoop(): Promise<void> {
    const config = await resolveGitHubConfig();

    if (!config.token) {
      log.warn("SOS_GITHUB_TOKEN not set — GitHub sync disabled");
      await writeSyncLog(
        "warn",
        "hot_sync",
        "GitHub sync disabled: SOS_GITHUB_TOKEN not configured",
      );
      return;
    }

    if (!config.org) {
      log.info("GitHub sync disabled: no org configured (SOS_GITHUB_ORG or Settings → GitHub)");
      await writeSyncLog(
        "info",
        "hot_sync",
        "GitHub sync disabled: no org configured (set SOS_GITHUB_ORG or Settings → GitHub)",
      );
      return;
    }

    if (!config.syncEnabled) {
      log.info("GitHub sync disabled via config");
      await writeSyncLog("info", "hot_sync", "GitHub sync disabled via config");
      return;
    }

    log.info("Starting GitHub sync service", {
      org: config.org,
      historyDays: config.historyDays,
      hotInterval: config.hotIntervalSeconds,
      warmInterval: config.warmIntervalSeconds,
    });

    await writeSyncLog("info", "hot_sync", `Sync service starting for org ${config.org}`);

    this.running = true;
    try {
      await this.prepareOrg(config);
    } catch (err) {
      // No loop was scheduled, so the status mustn't say it's running, and a
      // later reconcile() can try again.
      this.running = false;
      throw err;
    }

    // Start the loop
    this.scheduleNext();
  }

  /** Set up the schedule and the backfill for an org. */
  private async prepareOrg(config: ResolvedGitHubConfig): Promise<void> {
    const org = config.org.toLowerCase();

    // Restore last hot sync cursor from MongoDB (survives reboots)
    const cursor = await getSyncCursor(org);
    const restoredLastRun = cursor.last_hot_sync_at;
    if (restoredLastRun) {
      log.info("Restored hot sync cursor from MongoDB", {
        last_hot_sync_at: restoredLastRun.toISOString(),
      });
    }

    // Restore per-task last-run timestamps so we resume timers after restart
    const taskTimestamps = await getTaskLastRunTimestamps(org);

    const hotIntervalMs = config.hotIntervalSeconds * 1000;
    const warmIntervalMs = config.warmIntervalSeconds * 1000;
    const contributionIntervalMs = 3600_000; // every hour

    // Initialize tasks
    this.tasks = [
      {
        id: "hot-prs",
        type: "hot-prs",
        priority: 1,
        nextRunAt: computeNextRunAt(taskTimestamps["hot-prs"], hotIntervalMs),
        intervalMs: hotIntervalMs,
        lastRunAt: restoredLastRun,
      },
      {
        id: "org-sync",
        type: "org-sync",
        priority: 2,
        nextRunAt: computeNextRunAt(taskTimestamps["org-sync"], warmIntervalMs),
        intervalMs: warmIntervalMs,
        lastRunAt: taskTimestamps["org-sync"],
      },
      {
        id: "contributions",
        type: "contributions",
        priority: 3,
        nextRunAt: computeNextRunAt(taskTimestamps.contributions, contributionIntervalMs),
        intervalMs: contributionIntervalMs,
        lastRunAt: taskTimestamps.contributions,
      },
    ];

    log.info("Restored task schedules from MongoDB", {
      tasks: this.tasks.map((t) => ({
        type: t.type,
        nextRunAt: t.nextRunAt.toISOString(),
        lastRunAt: t.lastRunAt?.toISOString(),
      })),
    });

    // Recover any chunks left stuck as "in_progress" from a previous crash/restart
    const recovered = await resetStaleInProgressChunks(org, "prs");
    if (recovered > 0) {
      log.info("Recovered stale in_progress chunks", { recovered });
      await writeSyncLog(
        "info",
        "backfill",
        `Recovered ${recovered} stale in_progress chunk(s) → pending`,
      );
    }

    // Initialize backfill chunks
    await this.initializeBackfillChunks(config);

    this.org = org; // last, so a failure above is retried
  }

  stop(): void {
    this.running = false;
    if (this.loopHandle) {
      clearTimeout(this.loopHandle);
      this.loopHandle = null;
    }
    log.info("GitHub sync service stopped");
  }

  /**
   * Force a specific task to run now (from UI trigger button). Returns false
   * when nothing would run it: the service isn't running or sync is off.
   */
  async triggerTask(
    type: "hot-prs" | "backfill-chunk" | "org-sync" | "contributions",
  ): Promise<boolean> {
    if (!this.running || !(await resolveGitHubConfig()).syncEnabled) return false;
    // If it's a backfill trigger, also reset failed chunks
    if (type === "backfill-chunk") {
      await this.resetFailedChunks();
      // The task is dropped when a backfill finishes or gives up.
      this.ensureBackfillTask(0);
      return true;
    }
    const task = this.tasks.find((t) => t.type === type);
    if (task) task.nextRunAt = new Date();
    return !!task;
  }

  /** Get the current sync status for the API. */
  async getStatus(): Promise<{
    enabled: boolean;
    running: boolean;
    active_task: { type: string; started_at: string } | null;
    tasks: Array<{
      id: string;
      type: string;
      priority: number;
      nextRunAt: string;
      lastRunAt?: string;
    }>;
  }> {
    const config = await resolveGitHubConfig();
    return {
      enabled: config.syncEnabled && !!config.token,
      // The loop idles while sync is switched off, so it isn't running then.
      running: this.running && config.syncEnabled,
      active_task: this.activeTask
        ? { type: this.activeTask.type, started_at: this.activeTask.started_at.toISOString() }
        : null,
      tasks: this.tasks.map((t) => ({
        id: t.id,
        type: t.type,
        priority: t.priority,
        nextRunAt: t.nextRunAt.toISOString(),
        lastRunAt: t.lastRunAt?.toISOString(),
      })),
    };
  }

  // --- Private ---

  private scheduleNext(): void {
    if (!this.running) return;

    // Find the next task to run
    const now = Date.now();
    let nextTask: SyncTask | null = null;
    let soonestMs = Infinity;

    for (const task of this.tasks) {
      const msUntil = task.nextRunAt.getTime() - now;
      if (msUntil <= 0) {
        // Ready to run — pick highest priority
        if (!nextTask || task.priority < nextTask.priority) {
          nextTask = task;
        }
      } else if (msUntil < soonestMs) {
        soonestMs = msUntil;
      }
    }

    if (nextTask) {
      // Run it now
      this.loopHandle = setTimeout(() => this.runTask(nextTask!), 0);
    } else {
      // Wait for the soonest task
      const waitMs = Math.min(soonestMs, 10_000); // cap at 10s for responsiveness
      this.loopHandle = setTimeout(() => this.scheduleNext(), waitMs);
    }
  }

  private async runTask(task: SyncTask): Promise<void> {
    if (!this.running) return;

    const startedAt = new Date();
    this.activeTask = { type: task.type, started_at: startedAt };

    try {
      const config = await resolveGitHubConfig();

      // Sync can be switched off in Settings while the service runs. Idle
      // rather than stop, so switching it back on resumes the schedule.
      if (!config.syncEnabled || !config.org) return;

      // The org can be changed in Settings while the service runs. Everything
      // scheduled so far, this task included, belongs to the previous org.
      if (config.org.toLowerCase() !== this.org) {
        await writeSyncLog("info", "hot_sync", `Org changed to ${config.org}: starting over`);
        await this.prepareOrg(config);
        return;
      }

      switch (task.type) {
        case "hot-prs":
          await syncOpenPrs(config.token, config.org, task.lastRunAt);
          // Persist cursor so it survives reboots. It's the start time: the
          // next search is `updated:>=cursor` and a sync can take minutes, so
          // a later stamp would skip PRs updated while this one ran.
          await setSyncCursor(config.org.toLowerCase(), startedAt);
          break;

        case "org-sync":
          await syncOrg(config.token, config.org);
          break;

        case "backfill-chunk":
          await this.runBackfill(config);
          break;

        case "contributions":
          await rebuildContributions(config.org);
          break;
      }

      task.lastRunAt = startedAt;

      // Persist task timestamp so it survives reboots
      try {
        await setTaskLastRun(config.org.toLowerCase(), task.type, task.lastRunAt);
      } catch (persistErr: unknown) {
        log.warn("Failed to persist task timestamp", {
          task: task.id,
          error: (persistErr as Error).message,
        });
      }
    } catch (err: unknown) {
      log.error("Sync task failed", {
        task: task.id,
        error: (err as Error).message,
      });
      // Don't crash the loop — just log and continue
    } finally {
      this.activeTask = null;
      // Reschedule this task and continue the loop
      task.nextRunAt = new Date(Date.now() + task.intervalMs);
      this.scheduleNext();
    }
  }

  /** Queue the backfill task, or bring it forward if it's already queued. */
  private ensureBackfillTask(delayMs: number): void {
    const nextRunAt = new Date(Date.now() + delayMs);
    const queued = this.tasks.find((t) => t.type === "backfill-chunk");
    if (queued) {
      queued.nextRunAt = nextRunAt;
      return;
    }
    this.tasks.push({
      id: "backfill-chunk",
      type: "backfill-chunk",
      priority: 2, // between hot and cold
      nextRunAt,
      intervalMs: 5_000, // process chunks every 5s (limited by budget)
    });
  }

  private async runBackfill(config: ResolvedGitHubConfig): Promise<void> {
    const budget = getRateLimitBudget();

    // Check if we have budget for backfill
    if (!budget.canSpendRest(10)) {
      log.debug("Not enough REST budget for backfill, skipping");
      return;
    }

    // Find the next incomplete chunk
    const incomplete = await getIncompleteChunks(config.org.toLowerCase(), "prs");
    if (incomplete.length === 0) {
      // All chunks complete — remove backfill task from queue
      this.tasks = this.tasks.filter((t) => t.type !== "backfill-chunk");
      await writeSyncLog("info", "backfill", "Historical backfill 100% complete!");
      return;
    }

    // Find first chunk that hasn't permanently failed (3+ attempts)
    const next = incomplete.find((c) => !(c.attempt >= 3 && c.status === "failed"));
    if (!next) {
      // All remaining chunks are permanently failed — remove backfill task
      this.tasks = this.tasks.filter((t) => t.type !== "backfill-chunk");
      log.warn("All remaining backfill chunks have permanently failed (3+ attempts)");
      await writeSyncLog(
        "warn",
        "backfill",
        "All remaining chunks permanently failed. Trigger manually to reset.",
      );
      return;
    }

    const chunkStart = next.chunk_start.toISOString().split("T")[0];
    const chunkEnd = next.chunk_end.toISOString().split("T")[0];
    const org = config.org.toLowerCase();

    await syncChunk(config.token, org, chunkStart, chunkEnd);
  }

  private async initializeBackfillChunks(config: ResolvedGitHubConfig): Promise<void> {
    const chunkConfig = parseChunkConfig({
      epochDate: config.chunkEpoch,
      chunkDays: config.chunkDays,
      historyDays: config.historyDays,
    });

    const org = config.org.toLowerCase();
    const since = new Date(Date.now() - chunkConfig.historyDays * MS_PER_DAY);
    const now = new Date();
    const allChunks = getAllChunks(since, now, chunkConfig.epochDate, chunkConfig.chunkDays);

    // Clean up any stale wrong-cased chunk docs (from org casing bug)
    const staleResult = await getSyncChunksCollection().deleteMany({
      org: { $ne: org, $regex: new RegExp(`^${org}$`, "i") },
      data_type: "prs",
    } as any);
    if (staleResult.deletedCount > 0) {
      log.info("Cleaned up stale wrong-cased chunk docs", { deleted: staleResult.deletedCount });
    }

    // Detect chunk-size drift: if existing chunks have a different span than
    // the configured chunkDays, drop them all and re-initialize.
    const existingSample = await getSyncChunksCollection().findOne({
      org,
      data_type: "prs",
    } as any);
    if (existingSample) {
      const existingSpanMs =
        existingSample.chunk_end.getTime() - existingSample.chunk_start.getTime();
      const configuredSpanMs = chunkConfig.chunkDays * MS_PER_DAY;
      if (Math.abs(existingSpanMs - configuredSpanMs) > 60_000) {
        const oldDays = Math.round(existingSpanMs / MS_PER_DAY);
        log.warn("Chunk size changed, dropping stale chunks and re-initializing", {
          oldChunkDays: oldDays,
          newChunkDays: chunkConfig.chunkDays,
        });
        await getSyncChunksCollection().deleteMany({ org, data_type: "prs" } as any);
        await writeSyncLog(
          "warn",
          "backfill",
          `Chunk size changed from ${oldDays}d → ${chunkConfig.chunkDays}d. Dropped all chunks and re-initializing.`,
        );
      }
    }

    log.info("Initializing backfill chunks", {
      total: allChunks.length,
      chunkDays: chunkConfig.chunkDays,
      since: since.toISOString(),
    });

    // Ensure each chunk has a document in github_sync_chunks
    let pendingCount = 0;
    for (const chunk of allChunks) {
      const docId = buildChunkDocId("prs", org, chunk.id);
      const existing = await getSyncChunk(docId);

      if (!existing) {
        await upsertSyncChunk({
          _id: docId,
          org,
          data_type: "prs",
          chunk_start: new Date(chunk.start),
          chunk_end: new Date(chunk.end),
          status: "pending",
          pages_fetched: 0,
          total_items: 0,
          attempt: 0,
        });
        pendingCount++;
      }
    }

    if (pendingCount > 0) {
      this.ensureBackfillTask(10_000);

      await writeSyncLog(
        "info",
        "backfill",
        `Initialized ${pendingCount} pending backfill chunks (${allChunks.length} total)`,
      );
    } else {
      // Check if there are any incomplete
      const stats = await getChunkStats(org, "prs");
      if (stats.pending > 0 || stats.in_progress > 0 || stats.failed > 0) {
        this.ensureBackfillTask(10_000);
      }
    }
  }

  private async resetFailedChunks(): Promise<void> {
    const config = await resolveGitHubConfig();
    const org = config.org.toLowerCase();
    await getSyncChunksCollection().updateMany(
      { org, status: { $in: ["failed", "in_progress"] } },
      { $set: { status: "pending", attempt: 0 }, $unset: { error: 1 } } as any,
    );
    await writeSyncLog("info", "backfill", "Reset all failed/stuck chunks for retry");
  }
}

// Singleton instance
let instance: GitHubSyncService | null = null;

export function getGitHubSyncService(): GitHubSyncService {
  if (!instance) {
    instance = new GitHubSyncService();
  }
  return instance;
}
