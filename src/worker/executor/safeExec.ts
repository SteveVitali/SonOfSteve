/**
 * Child-process helpers for the worker. Every external command goes through
 * `execFileSync` with an argument array, never a shell string, so text that
 * comes from Slack, Discord, PR titles, branch names or LLM output can't run
 * as shell syntax.
 *
 * Argument arrays don't stop *option* injection (a value starting with `-`),
 * so refs and logins that reach git/gh are also validated here.
 */
import { execFile, execFileSync } from "node:child_process";
import { createLogger } from "../../shared/logger.js";

const log = createLogger("worker:exec");

/** Large enough for big diffs and `gh` JSON; the Node default is 1 MiB. */
const MAX_BUFFER = 64 * 1024 * 1024;

export interface RunOptions {
  cwd?: string;
  /** Milliseconds before the process is killed. Default 60 s. */
  timeoutMs?: number;
  /** Written to the child's stdin. */
  input?: string;
  /** The child's whole environment ({@link runAsync} only). Default: inherit. */
  env?: NodeJS.ProcessEnv;
}

/** Render argv for logs only. Never pass this to a shell. */
function displayArgs(file: string, args: readonly string[]): string {
  return [file, ...args]
    .map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : JSON.stringify(a.slice(0, 200))))
    .join(" ");
}

/** Run `file` with `args` (no shell) and return trimmed stdout. Throws on non-zero exit. */
export function run(file: string, args: readonly string[], opts: RunOptions = {}): string {
  log.info("exec", { cmd: displayArgs(file, args), cwd: opts.cwd });
  return execFileSync(file, args, {
    cwd: opts.cwd,
    encoding: "utf-8",
    timeout: opts.timeoutMs ?? 60_000,
    maxBuffer: MAX_BUFFER,
    ...(opts.input !== undefined ? { input: opts.input } : {}),
  }).trim();
}

/**
 * Async variant of {@link run}: doesn't block the event loop, so lease
 * heartbeats keep firing during long steps (clones, test suites). Rejects on
 * non-zero exit with `stdout`/`stderr` attached to the error.
 */
export function runAsync(
  file: string,
  args: readonly string[],
  opts: RunOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  log.info("exec", { cmd: displayArgs(file, args), cwd: opts.cwd });
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        cwd: opts.cwd,
        encoding: "utf-8",
        timeout: opts.timeoutMs ?? 60_000,
        maxBuffer: MAX_BUFFER,
        ...(opts.env ? { env: opts.env } : {}),
      },
      (err, stdout, stderr) => {
        if (err) {
          Object.assign(err, { stdout, stderr });
          reject(err);
        } else {
          resolve({ stdout, stderr });
        }
      },
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}

export function git(args: readonly string[], opts: RunOptions = {}): string {
  return run("git", args, opts);
}

export function gh(args: readonly string[], opts: RunOptions = {}): string {
  return run("gh", args, opts);
}

/**
 * Run a GitHub GraphQL request. The query and variables travel as a JSON body
 * on stdin, so no value is ever spliced into the query text or a command line.
 */
export function ghGraphql<T = unknown>(
  query: string,
  variables: Record<string, unknown> = {},
  timeoutMs = 30_000,
): T {
  const raw = gh(["api", "graphql", "--input", "-"], {
    input: JSON.stringify({ query, variables }),
    timeoutMs,
  });
  return JSON.parse(raw) as T;
}

/**
 * A conservative subset of git's ref-name rules (`git check-ref-format`):
 * ASCII letters, digits and `._/+-`; no leading `-` (option injection),
 * no `..`, `//`, `@{`, leading/trailing `/`, a component starting with `.`,
 * a trailing `.`, or a `.lock` suffix.
 */
export function isSafeRefName(name: string): boolean {
  if (name.length === 0 || name.length > 200) return false;
  if (!/^[A-Za-z0-9._/+-]+$/.test(name)) return false;
  if (name.startsWith("-") || name.startsWith("/") || name.endsWith("/")) return false;
  if (name.endsWith(".") || name.endsWith(".lock")) return false;
  if (name.includes("..") || name.includes("//") || name.includes("@{")) return false;
  if (name.split("/").some((part) => part.startsWith(".") || part.endsWith(".lock"))) return false;
  return true;
}

/** Throw unless `name` passes {@link isSafeRefName}. Returns the name for chaining. */
export function assertSafeRef(name: string, what = "branch"): string {
  if (!isSafeRefName(name)) {
    throw new Error(`Refusing unsupported ${what} name: ${JSON.stringify(name.slice(0, 100))}`);
  }
  return name;
}

/**
 * A GitHub user login (1–39 alphanumerics or single hyphens, not starting or
 * ending with a hyphen), or a team reviewer in `org/team-slug` form.
 */
export function isValidReviewer(login: string): boolean {
  const user = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
  const [owner, team, ...rest] = login.split("/");
  if (rest.length > 0) return false;
  if (team === undefined) return user.test(owner);
  return user.test(owner) && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(team);
}

/**
 * Split reviewers into valid logins (deduplicated) and rejected values.
 * Accepts a list or a comma/space-separated string, since reviewer lists can
 * come straight from LLM tool arguments.
 */
export function partitionReviewers(reviewers: readonly unknown[] | string | undefined | null): {
  valid: string[];
  rejected: string[];
} {
  const list: unknown[] =
    typeof reviewers === "string"
      ? reviewers.split(/[\s,]+/)
      : Array.isArray(reviewers)
        ? reviewers
        : [];
  const valid: string[] = [];
  const rejected: string[] = [];
  for (const item of list) {
    if (typeof item !== "string") {
      rejected.push(String(item));
      continue;
    }
    const raw = item;
    const login = raw.trim().replace(/^@/, "");
    if (!login) continue;
    if (isValidReviewer(login)) {
      if (!valid.includes(login)) valid.push(login);
    } else {
      rejected.push(raw);
    }
  }
  return { valid, rejected };
}

/** Parse a GitHub PR URL, accepting only GitHub's owner/repo character sets. */
export function parseGitHubPrUrl(prUrl: string): { owner: string; repo: string; number: number } {
  const match = prUrl.match(
    /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})\/pull\/(\d{1,9})(?:[/?#].*)?$/,
  );
  if (!match) {
    throw new Error(`Cannot parse GitHub PR URL: ${prUrl.slice(0, 200)}`);
  }
  return { owner: match[1], repo: match[2], number: Number(match[3]) };
}
