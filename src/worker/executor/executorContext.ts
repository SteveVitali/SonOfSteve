import { createLogger } from "../../shared/logger.js";
import type { ClaudeSession, JobDoc, JobMetrics } from "../../shared/types.js";
import type { WorkerApiClient } from "../apiClient.js";
import type { WorkerConfig } from "../config.js";
import { EventEmitter } from "../events.js";
import type { ClaudeResult } from "./claude.js";
import { claudeMetrics, toClaudeSession } from "./claudeMetrics.js";
import { CanceledError, LeaseAbortedError, RequeueError } from "./errors.js";
import type { WorktreeSlot } from "./worktreePool.js";
import { worktreePool } from "./worktreePool.js";

const log = createLogger("worker:executorContext");

/**
 * Shared context and helpers for PR-scoped job executors.
 *
 * Centralises boilerplate that was previously duplicated across
 * runRespondToComments, runSelfReviewPr, and runAddReviewComments:
 *   - Claude session tracking + cost computation
 *   - Metric aggregation
 *   - Timeout / lease / cancelation guards
 *   - Error handling (catch block)
 *   - Worktree cleanup (finally block)
 */
export class ExecutorContext {
  readonly events: EventEmitter;
  readonly startTime = Date.now();
  readonly maxRuntimeMs: number;
  readonly durations: NonNullable<JobMetrics["durations"]> = {};
  readonly claudeSessions: ClaudeSession[] = [];

  /** Set after acquiring a worktree slot so cleanup happens in `finally`. */
  acquiredSlot: WorktreeSlot | null = null;
  resolvedRepoId: string | undefined;

  constructor(
    readonly job: JobDoc,
    readonly workerId: string,
    readonly config: WorkerConfig,
    readonly api: WorkerApiClient,
    readonly leaseSignal: AbortSignal | undefined,
    readonly logLabel: string,
  ) {
    this.events = new EventEmitter(api, workerId, job.task_id);
    this.maxRuntimeMs = config.maxRuntimeMinutes * 60 * 1000;
  }

  // --- Claude session helpers ---

  pushClaudeSession(result: ClaudeResult, phase: ClaudeSession["phase"]): void {
    this.claudeSessions.push(toClaudeSession(result, phase));
  }

  // --- Metrics ---

  buildMetrics(): JobMetrics {
    this.durations.total_ms = Date.now() - this.startTime;
    return { durations: this.durations, claude: claudeMetrics(this.claudeSessions) };
  }

  // --- Guards ---

  checkTimeout(): void {
    if (Date.now() - this.startTime > this.maxRuntimeMs) {
      throw new Error(`Job exceeded max runtime of ${this.config.maxRuntimeMinutes} minutes`);
    }
  }

  checkLeaseAborted(): void {
    if (this.leaseSignal?.aborted) {
      throw new LeaseAbortedError(String(this.leaseSignal.reason || ""));
    }
  }

  async checkCanceled(): Promise<void> {
    this.checkLeaseAborted();
    const status = await this.api.getJobStatus(this.job.task_id);
    if (status === "CANCELED") {
      throw new CanceledError();
    }
  }

  // --- Error handling (shared catch block) ---

  async handleError(err: unknown): Promise<void> {
    const taskId = this.job.task_id;

    if (err instanceof CanceledError) {
      log.info("Job canceled during execution", { task_id: taskId });
      return;
    }

    if (err instanceof LeaseAbortedError) {
      log.warn("Job aborted due to lease loss", {
        task_id: taskId,
        reason: (err as Error).message,
      });
      return;
    }

    if (err instanceof RequeueError) {
      log.info("Requeuing job", { task_id: taskId, reason: err.reason });
      try {
        await this.api.requeue(taskId, this.workerId, err.reason);
        // biome-ignore lint/suspicious/noExplicitAny: error handling
      } catch (reqErr: any) {
        log.error("Failed to requeue job", { task_id: taskId, error: reqErr.message });
      }
      return;
    }

    log.error("Job failed", { task_id: taskId, error: (err as Error).message });
    try {
      await this.events.emit("FAILED", { error: (err as Error).message });
    } catch {
      /* best-effort */
    }

    try {
      const metrics = this.buildMetrics();
      await this.api.fail(taskId, this.workerId, {
        error: {
          code: (err as { code?: string }).code || "EXECUTION_ERROR",
          message: (err as Error).message,
          details: (err as Error).stack?.slice(0, 2000),
        },
        metrics,
      });
      // biome-ignore lint/suspicious/noExplicitAny: error handling
    } catch (failErr: any) {
      log.error("Failed to report job failure to server", {
        task_id: taskId,
        error: failErr.message,
      });
    }
  }

  // --- Worktree cleanup (shared finally block) ---

  async releaseWorktree(): Promise<void> {
    if (this.acquiredSlot && this.resolvedRepoId) {
      await worktreePool.release(this.resolvedRepoId, this.acquiredSlot.slotName);
    }
  }
}
