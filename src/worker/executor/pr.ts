import { createLogger } from "../../shared/logger.js";
import { redactSecrets } from "../../shared/redact.js";
import type { RepoEntry } from "./repoRegistry.js";
import { assertSafeRef, gh, parseGitHubPrUrl, partitionReviewers } from "./safeExec.js";

const log = createLogger("worker:pr");

/** Add reviewers, dropping anything that isn't a valid GitHub login or org/team. */
function addReviewers(prUrl: string, reviewers: readonly unknown[] | string, cwd?: string): void {
  const { valid, rejected } = partitionReviewers(reviewers);
  if (rejected.length > 0) {
    log.warn("Ignoring invalid reviewer names", { rejected: rejected.map((r) => r.slice(0, 60)) });
  }
  if (valid.length === 0) return;
  try {
    gh(["pr", "edit", prUrl, "--add-reviewer", valid.join(",")], { cwd, timeoutMs: 30_000 });
    log.info("Reviewers added", { reviewers: valid });
  } catch (err: unknown) {
    log.warn("Failed to add reviewers", { error: (err as Error).message });
  }
}

export interface PrCreateResult {
  url: string;
  draft?: boolean;
}

export function detectExistingPr(worktreePath: string, branch: string): string | null {
  try {
    const url = gh(["pr", "view", assertSafeRef(branch), "--json", "url", "-q", ".url"], {
      cwd: worktreePath,
    });
    if (url?.startsWith("http")) {
      log.info("Detected existing PR for branch", { branch, url });
      return url;
    }
    return null;
  } catch {
    return null;
  }
}

export function isPrDraft(worktreePath: string, branch: string): boolean {
  try {
    const result = gh(
      ["pr", "view", assertSafeRef(branch), "--json", "isDraft", "-q", ".isDraft"],
      {
        cwd: worktreePath,
      },
    );
    return result === "true";
  } catch {
    return false;
  }
}

/**
 * "sos: " and the job's generated title, or else the task's first line, cut at
 * a word boundary. Task text is often a long instruction, not a title.
 */
export function prTitle(taskText: string, jobTitle?: string, max = 72): string {
  const text = (jobTitle?.trim() || taskText.trim().split("\n")[0]).replace(/\s+/g, " ");
  if (text.length <= max) return `sos: ${text}`;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `sos: ${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, "")}…`;
}

export function createPr(
  worktreePath: string,
  repo: RepoEntry,
  branch: string,
  taskId: string,
  taskText: string,
  checksSummary: string,
  slackPermalink?: string,
  reviewers?: string[],
  draft?: boolean,
  jobTitle?: string,
): PrCreateResult {
  const isDraft = draft ?? repo.pr?.draft_by_default ?? true;
  const title = redactSecrets(prTitle(taskText, jobTitle));

  const bodyLines: string[] = [];
  bodyLines.push(`## Son of Steve — task \`${taskId}\``);
  bodyLines.push("");
  bodyLines.push(`**Task:** ${taskText}`);
  bodyLines.push("");
  if (slackPermalink) {
    bodyLines.push(`**Slack thread:** ${slackPermalink}`);
    bodyLines.push("");
  }
  if (checksSummary) {
    bodyLines.push("### Local Checks");
    bodyLines.push("```");
    bodyLines.push(checksSummary.slice(0, 2000));
    bodyLines.push("```");
    bodyLines.push("");
  }
  bodyLines.push("---");
  bodyLines.push("_Created by Son of Steve 🤖_");

  // Task text and check output can quote anything: strip secrets before posting.
  const body = redactSecrets(bodyLines.join("\n"));

  // Title and body are passed as argv / stdin, so no shell ever sees them.
  const args = [
    "pr",
    "create",
    "--title",
    title,
    "--body-file",
    "-",
    "--head",
    assertSafeRef(branch),
    "--base",
    assertSafeRef(repo.default_branch, "base branch"),
  ];
  if (isDraft) args.push("--draft");
  const prUrl = gh(args, { cwd: worktreePath, input: body });

  log.info("PR created", { url: prUrl, draft: isDraft });

  // Add reviewers only for non-draft PRs (draft PRs get reviewers on promote)
  if (!isDraft) {
    addReviewers(
      prUrl,
      [...(reviewers || []), ...(repo.pr?.reviewers_default || [])],
      worktreePath,
    );
  }

  return { url: prUrl, draft: isDraft };
}

/** Promote a draft PR to ready-for-review. Runs gh CLI directly. */
export function promotePr(prUrl: string, reviewers?: string[]): void {
  log.info("Promoting draft PR", { url: prUrl });
  parseGitHubPrUrl(prUrl); // throws on anything that isn't a github.com PR URL
  gh(["pr", "ready", prUrl], { timeoutMs: 30_000 });
  addReviewers(prUrl, reviewers || []);
}
