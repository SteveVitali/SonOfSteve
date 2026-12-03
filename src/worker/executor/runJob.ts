import { createLogger } from "../../shared/logger.js";
import { computeTokenCost } from "../../shared/modelPricing.js";
import { jobRequester } from "../../shared/owner.js";
import { slugify } from "../../shared/slug.js";
import type { ClaudeSession, JobDoc, JobMetrics } from "../../shared/types.js";
import { wrapUntrustedContext } from "../../shared/untrusted.js";
import type { WorkerApiClient } from "../apiClient.js";
import type { WorkerConfig } from "../config.js";
import { EventEmitter } from "../events.js";
import { buildCheckEnv } from "./agentSandbox.js";
import type { CIProvider } from "./ci/ciProvider.js";
import { createCIProvider } from "./ci/index.js";
import { type ClaudeResult, runClaude, runClaudeFix, runClaudeReview } from "./claude.js";
import { LeaseAbortedError, RequeueError } from "./errors.js";
import { commitAll, getDiff, hasChanges, hasNewCommits, hasUnpushedCommits, push } from "./git.js";
import { createPr, detectExistingPr, isPrDraft } from "./pr.js";
import { loadRegistry } from "./repoRegistry.js";
import { resolveRepo } from "./repoResolver.js";
import { runAsync } from "./safeExec.js";
import { buildResultSummary } from "./summarize.js";
import { ensureClone } from "./workspace.js";
import { type WorktreeSlot, worktreePool } from "./worktreePool.js";

const log = createLogger("worker:runJob");

/** Output tail of a finished or failed command, for summaries. */
function outputTail(result: { stdout?: string; stderr?: string; message?: string }): string {
  const text = [result.stdout, result.stderr].filter(Boolean).join("\n") || result.message || "";
  return text.slice(-500);
}

/**
 * Run the repo's lint and test commands (argv arrays from the registry, no
 * shell). Async, so the lease heartbeat keeps running during long test suites.
 * They get no credentials: the agent may have changed what they run.
 */
export async function runLocalChecks(
  worktreePath: string,
  commands: { lint?: string[]; test_fast?: string[]; test_full?: string[] } | undefined,
  level: "fast" | "full" | "none",
): Promise<{ ok: boolean; summary: string }> {
  if (level === "none" || !commands) {
    return { ok: true, summary: "Checks skipped" };
  }

  const results: string[] = [];
  let allOk = true;
  const env = buildCheckEnv();

  // Lint (argv arrays from the repo registry, run without a shell)
  if (commands.lint && commands.lint.length > 0) {
    try {
      const [lintBin, ...lintArgs] = commands.lint;
      const out = await runAsync(lintBin, lintArgs, {
        cwd: worktreePath,
        timeoutMs: 10 * 60_000,
        env,
      });
      results.push(`Lint: PASS\n${outputTail(out)}`);
    } catch (err: unknown) {
      allOk = false;
      results.push(
        `Lint: FAIL\n${outputTail(err as Error & { stdout?: string; stderr?: string })}`,
      );
    }
  }

  // Tests
  const testCmd = level === "full" ? commands.test_full : commands.test_fast;
  if (testCmd && testCmd.length > 0) {
    try {
      const [testBin, ...testArgs] = testCmd;
      const out = await runAsync(testBin, testArgs, {
        cwd: worktreePath,
        timeoutMs: 30 * 60_000,
        env,
      });
      results.push(`Tests (${level}): PASS\n${outputTail(out)}`);
    } catch (err: unknown) {
      allOk = false;
      results.push(
        `Tests (${level}): FAIL\n${outputTail(err as Error & { stdout?: string; stderr?: string })}`,
      );
    }
  }

  return { ok: allOk, summary: results.join("\n").slice(0, 3000) };
}

/** How a CI wait ended. Only "failed" is worth a (paid) fix attempt. */
export type CIOutcome = "passed" | "failed" | "timed_out" | "error";

/** Consecutive status-read errors before giving up on CI. */
const MAX_CI_READ_ERRORS = 3;

export async function waitForCI(
  provider: CIProvider,
  worktreePath: string,
  branch: string,
  timeoutMs: number,
  opts: { initialDelayMs?: number; pollIntervalMs?: number } = {},
): Promise<{ outcome: CIOutcome; success: boolean; summary: string; url?: string }> {
  const start = Date.now();
  const pollInterval = opts.pollIntervalMs ?? 30_000;
  let readErrors = 0;

  // Initial wait for CI to start
  await sleep(opts.initialDelayMs ?? 15_000);

  while (Date.now() - start < timeoutMs) {
    const result = await provider.pollChecks(worktreePath, branch);

    if (result.status === "error") {
      readErrors++;
      if (readErrors >= MAX_CI_READ_ERRORS) {
        return {
          outcome: "error",
          success: false,
          summary: `Couldn't read CI status: ${result.summary || "unknown error"}`,
        };
      }
    } else {
      readErrors = 0;
    }

    if (result.status === "completed") {
      if (result.conclusion === "success" || result.conclusion === "neutral") {
        return { outcome: "passed", success: true, summary: "CI passed", url: result.url };
      }
      return {
        outcome: "failed",
        success: false,
        summary: result.summary || "CI failed",
        url: result.url,
      };
    }

    await sleep(pollInterval);
  }

  return { outcome: "timed_out", success: false, summary: "CI timed out" };
}

/** Warning appended to the result when CI didn't pass, so DONE never hides a red PR. */
export function ciWarning(
  outcome: CIOutcome,
  opts: { fixEnabled: boolean; attempts: number; summary: string; timeoutMinutes: number },
): string {
  switch (outcome) {
    case "passed":
      return "";
    case "failed":
      if (opts.attempts > 0) return `⚠️ CI still failing after ${opts.attempts} fix attempt(s).`;
      return opts.fixEnabled
        ? "⚠️ CI failed (no automatic fix attempts are allowed: SOS_MAX_CI_FIX_ATTEMPTS=0)."
        : "⚠️ CI failed (automatic CI fixing is off for this job).";
    case "timed_out":
      return `⚠️ CI didn't finish within ${opts.timeoutMinutes} minutes; check the PR.`;
    case "error":
      return `⚠️ ${opts.summary}`;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Sentinel error when a job is canceled mid-execution. */
class CanceledError extends Error {
  constructor() {
    super("Job was canceled during execution");
    this.name = "CanceledError";
  }
}

export async function runJob(
  job: JobDoc,
  workerId: string,
  config: WorkerConfig,
  api: WorkerApiClient,
  leaseSignal?: AbortSignal,
): Promise<void> {
  const events = new EventEmitter(api, workerId, job.task_id);
  const startTime = Date.now();
  const maxRuntimeMs = config.maxRuntimeMinutes * 60 * 1000;

  let acquiredSlot: WorktreeSlot | null = null;
  let resolvedRepoId: string | undefined;

  // Metrics collection
  const durations: NonNullable<JobMetrics["durations"]> = {};
  const claudeSessions: ClaudeSession[] = [];

  function toClaudeSession(result: ClaudeResult, phase: ClaudeSession["phase"]): ClaudeSession {
    const session: ClaudeSession = { phase, duration_ms: result.duration_ms };
    if (result.model) session.model = result.model;
    if (result.input_tokens != null) session.input_tokens = result.input_tokens;
    if (result.output_tokens != null) session.output_tokens = result.output_tokens;
    if (result.duration_api_ms != null) session.duration_api_ms = result.duration_api_ms;
    if (result.num_turns != null) session.num_turns = result.num_turns;
    if (result.cost_usd != null) {
      session.cost_usd = result.cost_usd;
      session.cost_source = "provider";
    } else if (result.model && result.input_tokens != null && result.output_tokens != null) {
      const computed = computeTokenCost(result.model, result.input_tokens, result.output_tokens);
      if (computed != null) {
        session.cost_usd = computed;
        session.cost_source = "computed";
      }
    }
    return session;
  }

  function buildMetrics(): JobMetrics {
    durations.total_ms = Date.now() - startTime;
    const totalIn = claudeSessions.reduce((s, c) => s + (c.input_tokens ?? 0), 0);
    const totalOut = claudeSessions.reduce((s, c) => s + (c.output_tokens ?? 0), 0);
    const totalCost = claudeSessions.reduce((s, c) => s + (c.cost_usd ?? 0), 0);
    const hasProviderCost = claudeSessions.some((c) => c.cost_source === "provider");
    const hasCost = claudeSessions.some((c) => c.cost_usd != null);
    return {
      durations,
      claude: {
        sessions: claudeSessions,
        total_input_tokens: totalIn > 0 ? totalIn : undefined,
        total_output_tokens: totalOut > 0 ? totalOut : undefined,
        total_cost_usd: hasCost ? totalCost : undefined,
        cost_source: hasProviderCost ? "provider" : hasCost ? "computed" : undefined,
      },
    };
  }

  function checkTimeout() {
    if (Date.now() - startTime > maxRuntimeMs) {
      throw new Error(`Job exceeded max runtime of ${config.maxRuntimeMinutes} minutes`);
    }
  }

  function checkLeaseAborted() {
    if (leaseSignal?.aborted) {
      throw new LeaseAbortedError(String(leaseSignal.reason || ""));
    }
  }

  async function checkCanceled() {
    checkLeaseAborted();
    const status = await api.getJobStatus(job.task_id);
    if (status === "CANCELED") {
      throw new CanceledError();
    }
  }

  try {
    // 1) Resolve repo
    let t0 = Date.now();
    await events.emit("PHASE_STARTED", { phase: "resolve_repo" });
    const registry = loadRegistry(config.repoRegistryPath);
    const resolved = resolveRepo(registry, job.task_text, job.repo_hint);

    if (!resolved) {
      throw new Error(
        "Could not tell which repository this is about. Name one of them in your request. " +
          `Available repos: ${[...registry.repos.keys()].join(", ")}`,
      );
    }

    const repo = resolved.repo;
    resolvedRepoId = repo.id;
    await events.emit("REPO_RESOLVED", {
      repoId: repo.id,
      method: resolved.method,
      warning: resolved.warning,
    });
    durations.resolve_repo_ms = Date.now() - t0;
    checkTimeout();

    // 2) Prepare workspace via worktree pool
    t0 = Date.now();
    await events.emit("PHASE_STARTED", { phase: "prepare_workspace" });
    const clonePath = await ensureClone(config.workspaceRoot, repo);
    const branch = `sos/${job.task_id.slice(0, 8)}-${slugify(job.task_text, 30)}`;

    acquiredSlot = await worktreePool.acquire(repo, clonePath, job.task_id, branch);
    if (!acquiredSlot) {
      throw new RequeueError(
        `No worktree slots available for ${repo.id} (max: ${repo.max_worktrees})`,
      );
    }

    const worktreePath = acquiredSlot.worktreePath;
    await events.emit("WORKTREE_READY", {
      path: worktreePath,
      branch,
      worktree_slot: acquiredSlot.slotName,
    });
    durations.prepare_workspace_ms = Date.now() - t0;
    checkTimeout();

    // 3) Fetch Slack thread context (optional)
    let threadContext: string | undefined;
    if (job.slack?.channel_id && job.slack?.thread_ts) {
      try {
        const messages = await api.fetchSlackThread(job.slack.channel_id, job.slack.thread_ts);
        if (messages.length > 0) {
          threadContext = messages
            // Mark messages from people who can't direct the bot (see auth/chatAccess.ts).
            // biome-ignore lint/suspicious/noExplicitAny: dynamic type
            .map((m: any) => `[${m.user}${m.trusted === false ? " · untrusted" : ""}]: ${m.text}`)
            .join("\n")
            .slice(0, 5000);
        }
      } catch {
        // Non-fatal
      }
    }

    // 4) Fetch unified context (KB + Memory) via context assembly layer.
    //    Falls back to legacy KB-only research pipeline if unified endpoint unavailable.
    //    Opt-in (SOS_JOB_KB_CONTEXT=true): retrieved text may come from other people.
    let kbContext: string | undefined;
    if (config.jobKbContext) {
      try {
        const scope = job.plan?.summary ? "create_job" : "agent_task";
        const unified = await api.getUnifiedContext({
          query: job.task_text,
          owner: jobRequester(job) || "system",
          scopes: [scope, "all"],
          allowDeep: false, // Workers use fast path for latency
        });
        if (unified.context) {
          kbContext = unified.context;
          log.info("Unified context fetched for job", {
            task_id: job.task_id,
            kb_items: unified.metadata.kb_items_used,
            memory_items: unified.metadata.memory_items_used,
            reranker: unified.metadata.reranker_called,
            duration_ms: unified.metadata.total_duration_ms,
          });
        }
      } catch {
        // Fall back to legacy KB-only research pipeline
        try {
          const scope = job.plan?.summary ? "create_job" : "agent_task";
          const research = await api.researchKnowledgeBases({
            query: job.task_text,
            scopes: [scope, "all"],
            strategy: "deep",
            consumer: { type: "worker_job", id: job.task_id },
          });
          if (research.context) {
            kbContext = research.context;
            log.info("KB research context fetched for job (legacy fallback)", {
              task_id: job.task_id,
              session_id: research.session_id,
              chunks: research.metrics.chunks_used,
            });
          }
        } catch {
          // Fall back to simple search
          try {
            const scope = job.plan?.summary ? "create_job" : "agent_task";
            const kbResults = await api.searchKnowledgeBases(job.task_text, [scope, "all"]);
            if (kbResults.length > 0) {
              kbContext = kbResults
                .map(
                  (r) =>
                    `[${r.kb_name}${r.metadata.section ? ` > ${r.metadata.section}` : ""}] (${r.source_file}, score: ${r.score.toFixed(2)}):\n${r.content}`,
                )
                .join("\n\n---\n\n");
              log.info("KB context fetched via simple search fallback", {
                task_id: job.task_id,
                chunks: kbResults.length,
              });
            }
          } catch {
            // Non-fatal
          }
        }
      }
    }

    // Delimit retrieved text as data, whichever path produced it.
    if (kbContext) kbContext = wrapUntrustedContext(kbContext);

    // 5) Run Claude Code CLI
    await checkCanceled();
    t0 = Date.now();
    await events.emit("CLAUDE_STARTED", {});
    const claudeResult = await runClaude(
      worktreePath,
      job.task_text,
      repo,
      threadContext,
      job.attachments,
      leaseSignal,
      job.plan?.summary,
      kbContext,
    );
    durations.claude_code_ms = Date.now() - t0;
    claudeSessions.push(toClaudeSession(claudeResult, "code"));
    await events.emit("CLAUDE_FINISHED", {
      summary: claudeResult.summary.slice(0, 1000),
    });
    checkTimeout();

    if (!claudeResult.success) {
      throw new Error(`Claude Code failed: ${claudeResult.summary.slice(0, 500)}`);
    }

    // 5) Check for changes (uncommitted, committed, or pushed by Claude)
    const uncommitted = hasChanges(worktreePath);
    const newCommits = hasNewCommits(worktreePath, repo.default_branch);
    const claudeCreatedPr = detectExistingPr(worktreePath, branch);
    const claudeHandledEverything = !uncommitted && !newCommits && !!claudeCreatedPr;

    if (!uncommitted && !newCommits && !claudeCreatedPr) {
      // Genuinely no changes anywhere — complete gracefully, don't fail
      log.warn("No changes detected after Claude", { task_id: job.task_id });
      await api.complete(job.task_id, workerId, {
        result_summary:
          "Claude Code completed but produced no changes. Task may already be done or was not actionable.",
      });
      return;
    }
    log.info("Post-Claude change detection", {
      uncommitted,
      newCommits,
      claudeCreatedPr: !!claudeCreatedPr,
    });

    // If Claude already committed, pushed, and created a PR — skip to CI monitoring
    let prUrl: string;
    let prIsDraft = false;
    let checks = { ok: true, summary: "Checks skipped" };

    if (claudeHandledEverything) {
      log.info("Claude already committed, pushed, and created PR — skipping to CI", {
        pr: claudeCreatedPr,
      });
      prUrl = claudeCreatedPr;
      prIsDraft = isPrDraft(worktreePath, branch);
      await events.emit("PR_CREATED", { url: prUrl, claude_created: true, draft: prIsDraft });
    } else {
      // 6) Run local checks (only if there are uncommitted changes to validate)
      const testLevel = job.test_level || config.testLevelDefault;
      if (uncommitted) {
        t0 = Date.now();
        await events.emit("LOCAL_CHECKS_STARTED", { level: testLevel });
        checks = await runLocalChecks(worktreePath, repo.commands, testLevel);
        durations.local_checks_ms = Date.now() - t0;
        await events.emit("LOCAL_CHECKS_FINISHED", {
          ok: checks.ok,
          summary: checks.summary.slice(0, 500),
        });
        checkTimeout();

        if (!checks.ok && config.requireLocalTestsBeforePr) {
          // One local fix attempt with Claude
          log.info("Local checks failed, attempting fix", { task_id: job.task_id });
          const fixResult = await runClaude(
            worktreePath,
            `Fix the following failures:\n${checks.summary}`,
            repo,
            undefined,
            undefined,
            leaseSignal,
          );
          if (fixResult.success) {
            checks = await runLocalChecks(worktreePath, repo.commands, testLevel);
          }
          if (!checks.ok) {
            throw new Error(
              `Local checks failed after fix attempt:\n${checks.summary.slice(0, 1000)}`,
            );
          }
        }
      }

      // 7) Self-review (only if there are uncommitted changes to review)
      if (uncommitted || hasChanges(worktreePath)) {
        t0 = Date.now();
        await events.emit("SELF_REVIEW_STARTED", {});
        const diff = getDiff(worktreePath);
        if (diff) {
          const reviewResult = await runClaudeReview(worktreePath, repo, diff, leaseSignal);
          claudeSessions.push(toClaudeSession(reviewResult, "review"));
          durations.self_review_ms = Date.now() - t0;
          await events.emit("SELF_REVIEW_FINISHED", {
            success: reviewResult.success,
            summary: reviewResult.summary.slice(0, 1000),
          });

          // Re-run local checks after review changes
          if (reviewResult.success && hasChanges(worktreePath)) {
            const postReviewChecks = await runLocalChecks(worktreePath, repo.commands, testLevel);
            if (!postReviewChecks.ok) {
              log.warn("Post-review local checks failed", {
                summary: postReviewChecks.summary.slice(0, 300),
              });
            }
          }
        } else {
          await events.emit("SELF_REVIEW_FINISHED", {
            success: true,
            summary: "No diff to review",
          });
        }
      } else {
        await events.emit("SELF_REVIEW_FINISHED", {
          success: true,
          summary: "Skipped (Claude already committed)",
        });
      }
      checkTimeout();

      // 8) Commit + push (skip steps Claude already performed)
      t0 = Date.now();
      await events.emit("PHASE_STARTED", { phase: "commit_push" });
      const shortSummary = claudeResult.summary.split("\n")[0]?.slice(0, 60) || "automated changes";
      if (hasChanges(worktreePath)) {
        const sha = commitAll(
          worktreePath,
          `sos: ${shortSummary} (task ${job.task_id.slice(0, 8)})`,
        );
        await events.emit("COMMIT_CREATED", { sha, message: shortSummary });
      } else {
        log.info("Skipping commit — Claude already committed all changes");
      }
      checkTimeout();

      // Re-check: if changes were reverted during self-review, there may be nothing to ship
      if (!hasChanges(worktreePath) && !hasNewCommits(worktreePath, repo.default_branch)) {
        log.warn("No changes remain after self-review", { task_id: job.task_id });
        await api.complete(job.task_id, workerId, {
          result_summary:
            "Claude Code completed but all changes were reverted during self-review. Task may already be done or was not actionable.",
        });
        return;
      }

      await checkCanceled();
      if (hasUnpushedCommits(worktreePath, branch)) {
        push(worktreePath, branch);
        await events.emit("BRANCH_PUSHED", { branch });
      } else {
        log.info("Skipping push — branch already up to date with remote");
      }
      checkTimeout();

      durations.commit_push_ms = Date.now() - t0;

      // 9) Create PR (detect if Claude already created one)
      await checkCanceled();
      await events.emit("PHASE_STARTED", { phase: "create_pr" });
      const existingPr = detectExistingPr(worktreePath, branch);
      if (existingPr) {
        prUrl = existingPr;
        prIsDraft = isPrDraft(worktreePath, branch);
        log.info("Using existing PR created by Claude", { url: prUrl, draft: prIsDraft });
        await events.emit("PR_CREATED", { url: prUrl, claude_created: true, draft: prIsDraft });
      } else {
        const prResult = createPr(
          worktreePath,
          repo,
          branch,
          job.task_id,
          job.task_text,
          checks.summary,
          job.slack?.permalink,
          job.reviewers,
          undefined,
          job.title,
        );
        prUrl = prResult.url;
        prIsDraft = prResult.draft ?? false;
        await events.emit("PR_CREATED", { url: prUrl, draft: prIsDraft });
      }
    }
    checkTimeout();

    // 10) CI monitoring + fix loop
    const ciFixEnabled = job.ci_fix_enabled ?? true;
    const ciProvider = createCIProvider(repo.ci?.provider);
    let ciAttempt = 0;
    let ciPassed = false;
    const ciProviderName = ciProvider?.name || "none";
    const ciTestLevel = job.test_level || config.testLevelDefault;

    const ciStartTime = Date.now();
    const CI_TIMEOUT_MINUTES = 10;
    let ciOutcome: CIOutcome = "passed";
    let ciSummary = "";
    if (!ciProvider) {
      // No CI provider configured — skip monitoring entirely
      log.info("No CI provider configured, skipping CI monitoring", { repoId: repo.id });
      ciPassed = true;
    } else {
      // Wait for CI
      const ciResult = await waitForCI(
        ciProvider,
        worktreePath,
        branch,
        CI_TIMEOUT_MINUTES * 60 * 1000,
      );
      ciOutcome = ciResult.outcome;
      ciSummary = ciResult.summary;
      await events.emit("CI_STATUS", {
        status: ciResult.success ? "success" : "failure",
        conclusion: ciResult.success ? "success" : ciResult.outcome,
        url: ciResult.url,
      });

      if (ciResult.success) {
        ciPassed = true;
      } else if (ciFixEnabled && ciResult.outcome === "failed") {
        // CI fix loop: only for real check failures. A timeout or an unreadable
        // status isn't something Claude can fix, so it doesn't spend a fix run.
        while (ciAttempt < config.maxCiFixAttempts && !ciPassed) {
          checkTimeout();
          await checkCanceled();
          ciAttempt++;
          await events.emit("CI_FAILED", {
            attempt: ciAttempt,
            summary: ciResult.summary.slice(0, 500),
          });
          await events.emit("CI_FIX_STARTED", { attempt: ciAttempt });

          // Get failure details
          const failureSummary = await ciProvider.getFailureSummary(worktreePath, branch);
          if (!failureSummary || /^No failed checks found/i.test(failureSummary)) {
            log.warn("CI reported failure but no failed checks were found; not running a fix");
            break;
          }

          // Run Claude fix
          checkLeaseAborted();
          const fixResult = await runClaudeFix(worktreePath, repo, failureSummary, leaseSignal);
          claudeSessions.push(toClaudeSession(fixResult, "fix"));
          durations.ci_fix_ms = (durations.ci_fix_ms || 0) + (fixResult.duration_ms || 0);
          await events.emit("CI_FIX_FINISHED", {
            attempt: ciAttempt,
            summary: fixResult.summary.slice(0, 500),
          });

          if (fixResult.success && hasChanges(worktreePath)) {
            // Re-run local checks
            const fixChecks = await runLocalChecks(worktreePath, repo.commands, ciTestLevel);
            if (fixChecks.ok || !config.requireLocalTestsBeforePr) {
              commitAll(
                worktreePath,
                `sos: CI fix attempt ${ciAttempt} (task ${job.task_id.slice(0, 8)})`,
              );
              push(worktreePath, branch);

              // Wait for CI again
              const retryResult = await waitForCI(
                ciProvider,
                worktreePath,
                branch,
                CI_TIMEOUT_MINUTES * 60 * 1000,
              );
              ciOutcome = retryResult.outcome;
              ciSummary = retryResult.summary;
              await events.emit("CI_STATUS", {
                status: retryResult.success ? "success" : "failure",
                conclusion: retryResult.success ? "success" : retryResult.outcome,
                url: retryResult.url,
              });

              if (retryResult.success) {
                ciPassed = true;
              } else if (retryResult.outcome !== "failed") {
                break; // timed out or unreadable: stop spending fix attempts
              }
            }
          }
        }
      }
    }
    durations.ci_wait_ms = Date.now() - ciStartTime - (durations.ci_fix_ms || 0);

    // 11) Complete or fail
    const warning = ciPassed
      ? ""
      : ciWarning(ciOutcome, {
          fixEnabled: ciFixEnabled,
          attempts: ciAttempt,
          summary: ciSummary,
          timeoutMinutes: CI_TIMEOUT_MINUTES,
        });
    const resultSummary = [
      buildResultSummary(worktreePath, claudeResult.summary, checks.summary, prUrl),
      warning,
    ]
      .filter(Boolean)
      .join("\n\n");

    const metrics = buildMetrics();

    // When CI didn't pass, resultSummary carries an explicit warning, so a job
    // never finishes silently over a red or unknown CI.
    if (prIsDraft) {
      // Draft PR — set WAITING_FOR_APPROVAL instead of DONE
      await events.emit("PR_READY_FOR_APPROVAL", { url: prUrl });
      await api.awaitApproval(job.task_id, workerId, {
        result_summary: resultSummary,
        pr_urls: [prUrl],
        ci: { provider: ciProviderName },
        metrics,
      });
    } else {
      await api.complete(job.task_id, workerId, {
        result_summary: resultSummary,
        pr_urls: [prUrl],
        ci: { provider: ciProviderName },
        metrics,
      });
    }
  } catch (err: unknown) {
    if (err instanceof CanceledError) {
      log.info("Job canceled during execution", { task_id: job.task_id });
      return;
    }

    if (err instanceof LeaseAbortedError) {
      log.warn("Job aborted due to lease loss", {
        task_id: job.task_id,
        reason: (err as Error).message,
      });
      return;
    }

    if (err instanceof RequeueError) {
      log.info("Requeuing job", { task_id: job.task_id, reason: err.reason });
      try {
        await api.requeue(job.task_id, workerId, err.reason);
        // biome-ignore lint/suspicious/noExplicitAny: error handling
      } catch (reqErr: any) {
        log.error("Failed to requeue job", { task_id: job.task_id, error: reqErr.message });
      }
      return; // Don't release the slot — we never acquired one
    }

    log.error("Job failed", { task_id: job.task_id, error: (err as Error).message });
    try {
      await events.emit("FAILED", { error: (err as Error).message });
    } catch {
      /* best-effort */
    }

    try {
      const metrics = buildMetrics();
      await api.fail(job.task_id, workerId, {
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
        task_id: job.task_id,
        error: failErr.message,
      });
    }
  } finally {
    // Always release the worktree slot back to the pool
    if (acquiredSlot && resolvedRepoId) {
      await worktreePool.release(resolvedRepoId, acquiredSlot.slotName);
    }
  }
}
