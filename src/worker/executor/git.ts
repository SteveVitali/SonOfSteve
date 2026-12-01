import { createLogger } from "../../shared/logger.js";
import { assertSafeRef, git } from "./safeExec.js";

const log = createLogger("worker:git");

/** Pathspec that stages everything except Son of Steve's own scratch directory. */
const ADD_ALL = ["add", "-A", "--", ":!.sonofsteve"];

export function hasChanges(worktreePath: string): boolean {
  const status = git(["status", "--porcelain"], { cwd: worktreePath });
  return status.length > 0;
}

export function hasNewCommits(worktreePath: string, baseBranch: string): boolean {
  try {
    const range = `origin/${assertSafeRef(baseBranch, "base branch")}..HEAD`;
    const commits = git(["log", range, "--oneline"], { cwd: worktreePath });
    return commits.length > 0;
  } catch {
    return false;
  }
}

export function hasUnpushedCommits(worktreePath: string, branch: string): boolean {
  try {
    const range = `origin/${assertSafeRef(branch)}..HEAD`;
    const commits = git(["log", range, "--oneline"], { cwd: worktreePath });
    return commits.length > 0;
  } catch {
    // Remote branch may not exist yet — that means everything is unpushed
    return true;
  }
}

export function commitAll(worktreePath: string, message: string): string {
  git(ADD_ALL, { cwd: worktreePath });
  git(["commit", "-m", message], { cwd: worktreePath });
  const sha = git(["rev-parse", "HEAD"], { cwd: worktreePath });
  log.info("Committed", { sha, message });
  return sha;
}

export function push(worktreePath: string, branch: string): void {
  git(["push", "-u", "origin", assertSafeRef(branch)], { cwd: worktreePath });
  log.info("Pushed", { branch });
}

export function getCommitSummary(worktreePath: string): string {
  try {
    return git(["log", "--oneline", "-5"], { cwd: worktreePath });
  } catch {
    return "";
  }
}

export function getDiff(worktreePath: string): string {
  try {
    // Stage everything first so we diff all changes (tracked + untracked)
    git(ADD_ALL, { cwd: worktreePath });
    return git(["diff", "--cached"], { cwd: worktreePath });
  } catch {
    return "";
  }
}

export function getDiffVsBase(worktreePath: string, baseBranch: string): string {
  try {
    const range = `origin/${assertSafeRef(baseBranch, "base branch")}...HEAD`;
    return git(["diff", range], { cwd: worktreePath });
  } catch {
    return "";
  }
}

export function getDiffStats(worktreePath: string): string {
  try {
    return git(["diff", "--stat", "HEAD~1", "HEAD"], { cwd: worktreePath });
  } catch {
    return "";
  }
}
