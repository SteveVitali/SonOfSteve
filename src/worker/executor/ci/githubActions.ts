import { createLogger } from "../../../shared/logger.js";
import { redactSecrets } from "../../../shared/redact.js";
import { gh } from "../safeExec.js";
import type { CICheckResult, CIProvider } from "./ciProvider.js";

const log = createLogger("worker:ci:github");

const PR_CHECKS = ["pr", "checks", "--json", "name,state,bucket,link"];

/** Log text kept per failed job, and in all, from the end of each log. */
const LOG_CHARS_PER_JOB = 4_000;
const LOG_CHARS_TOTAL = 10_000;
const MAX_JOBS_WITH_LOGS = 3;

/** The Actions job ID in a check's link (…/actions/runs/<run>/job/<job>). */
export function actionsJobId(link: string): string | null {
  return link.match(/\/actions\/runs\/\d+\/job(?:s)?\/(\d+)/)?.[1] ?? null;
}

/**
 * The end of a failed job's log, without timestamps, colour codes or secrets.
 * `gh run view --log-failed` prints "job\tstep\ttimestamp line" per line.
 */
export function cleanLog(raw: string, maxChars = LOG_CHARS_PER_JOB): string {
  const lines = raw
    .split("\n")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI colour codes
    .map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""))
    .map((l) => (l.split("\t").length >= 3 ? l.split("\t").slice(2).join("\t") : l))
    .map((l) => l.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "").trimEnd());
  const text = redactSecrets(lines.join("\n").trim());
  return text.length > maxChars ? `…\n${text.slice(-maxChars)}` : text;
}

export class GitHubActionsProvider implements CIProvider {
  name = "github_actions";

  async pollChecks(worktreePath: string, _branch: string): Promise<CICheckResult> {
    try {
      const raw = gh(PR_CHECKS, { cwd: worktreePath, timeoutMs: 30_000 });
      if (!raw) {
        return { status: "pending" };
      }

      const checks = JSON.parse(raw) as Array<{
        name: string;
        state: string;
        bucket: string;
        link: string;
      }>;

      if (checks.length === 0) {
        return { status: "pending" };
      }

      const hasPending = checks.some(
        (c) => c.bucket === "pending" || c.state === "PENDING" || c.state === "QUEUED",
      );
      const hasFailed = checks.some((c) => c.bucket === "fail");
      const allSuccess = checks.every((c) => c.bucket === "pass" || c.bucket === "skipping");

      const url = checks[0]?.link;

      if (hasPending) {
        return { status: "in_progress", url };
      }
      if (allSuccess) {
        return { status: "completed", conclusion: "success", url };
      }
      if (hasFailed) {
        const failedNames = checks
          .filter((c) => c.bucket === "fail")
          .map((c) => c.name)
          .join(", ");
        return {
          status: "completed",
          conclusion: "failure",
          url,
          summary: `Failed checks: ${failedNames}`,
        };
      }

      return { status: "in_progress", url };
    } catch (err: unknown) {
      const message = ((err as { stderr?: string }).stderr || (err as Error).message || "").trim();
      // Right after a push GitHub may not have registered any checks yet.
      if (/no checks reported/i.test(message)) return { status: "pending" };
      log.warn("Failed to poll CI checks", { error: message });
      return { status: "error", summary: message.slice(0, 300) };
    }
  }

  async getFailureSummary(worktreePath: string, _branch: string): Promise<string> {
    try {
      const raw = gh(PR_CHECKS, { cwd: worktreePath, timeoutMs: 30_000 });
      const checks = JSON.parse(raw) as Array<{
        name: string;
        state: string;
        bucket: string;
        link: string;
      }>;

      const failed = checks.filter((c) => c.bucket === "fail");
      if (failed.length === 0) return "No failed checks found.";

      const lines = failed.map((c) => `- ${c.name}: ${c.bucket} (${c.link})`);
      return [
        `Failed CI checks:\n${lines.join("\n")}`,
        ...this.failedLogs(worktreePath, failed),
      ].join("\n\n");
    } catch (err: unknown) {
      log.warn("Failed to get CI failure summary", { error: (err as Error).message });
      return `Failed to retrieve CI failure details: ${(err as Error).message}`;
    }
  }

  /** The end of each failed job's log, so a fix run sees the actual errors. */
  private failedLogs(
    worktreePath: string,
    failed: Array<{ name: string; link: string }>,
  ): string[] {
    const out: string[] = [];
    let budget = LOG_CHARS_TOTAL;
    for (const check of failed.slice(0, MAX_JOBS_WITH_LOGS)) {
      const job = actionsJobId(check.link);
      if (!job || budget <= 0) continue;
      try {
        const raw = gh(["run", "view", "--job", job, "--log-failed"], {
          cwd: worktreePath,
          timeoutMs: 60_000,
        });
        const text = cleanLog(raw, Math.min(LOG_CHARS_PER_JOB, budget));
        if (!text) continue;
        budget -= text.length;
        out.push(`Log of "${check.name}" (end):\n${text}`);
      } catch (err: unknown) {
        log.warn("Couldn't read a failed job's log", { job, error: (err as Error).message });
      }
    }
    return out;
  }
}
