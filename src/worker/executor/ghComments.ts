import { createLogger } from "../../shared/logger.js";
import { redactSecrets } from "../../shared/redact.js";
import { assertSafeRef, gh, ghGraphql, parseGitHubPrUrl } from "./safeExec.js";

const log = createLogger("worker:ghComments");

export interface ReviewComment {
  id: string;
  body: string;
  author: string;
  /** GitHub's relationship of the author to the repo (OWNER, MEMBER, COLLABORATOR, …). */
  authorAssociation: string;
  diffHunk: string;
}

/** Associations trusted to steer the agent by default. */
const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/**
 * Keep only comments the agent should act on. By default that's comments from
 * the repo's owner, org members and collaborators: anyone can comment on a
 * public PR, and those comments become instructions to the agent.
 * SOS_PR_COMMENT_AUTHORS=all restores the old behavior.
 */
export function filterTrustedThreads(
  threads: ReviewThread[],
  mode: string | undefined = process.env.SOS_PR_COMMENT_AUTHORS,
): { threads: ReviewThread[]; droppedComments: number } {
  if (mode === "all") return { threads, droppedComments: 0 };
  let droppedComments = 0;
  const kept: ReviewThread[] = [];
  for (const t of threads) {
    const comments = t.comments.filter((c) => TRUSTED_ASSOCIATIONS.has(c.authorAssociation));
    droppedComments += t.comments.length - comments.length;
    if (comments.length > 0) kept.push({ ...t, comments });
  }
  return { threads: kept, droppedComments };
}

export interface ReviewThread {
  id: string;
  path: string;
  line: number | null;
  startLine: number | null;
  comments: ReviewComment[];
}

export interface ParsedPrUrl {
  owner: string;
  repo: string;
  number: number;
}

/**
 * Parse a GitHub PR URL into owner, repo, and PR number.
 * Handles https://github.com/OWNER/REPO/pull/123 (optionally with a trailing path).
 */
export function parsePrUrl(prUrl: string): ParsedPrUrl {
  return parseGitHubPrUrl(prUrl);
}

/** Read one field of a PR via `gh pr view`. */
function prField(prUrl: string, field: "headRefName" | "baseRefName"): string {
  parsePrUrl(prUrl); // only well-formed github.com PR URLs reach gh
  return gh(["pr", "view", prUrl, "--json", field, "-q", `.${field}`], { timeoutMs: 30_000 });
}

/**
 * Get the head branch name from a PR URL. Anyone who can open a PR picks this
 * name, so it is validated before it is used in any git command.
 */
export function getPrBranch(prUrl: string): string {
  const result = prField(prUrl, "headRefName");
  if (!result) throw new Error(`Could not determine branch for PR: ${prUrl}`);
  return assertSafeRef(result, "PR head branch");
}

/** Get the base branch name from a PR URL. */
export function getPrBaseBranch(prUrl: string): string {
  const result = prField(prUrl, "baseRefName");
  if (!result) throw new Error(`Could not determine base branch for PR: ${prUrl}`);
  return assertSafeRef(result, "PR base branch");
}

/** Fetch all unresolved review threads for a PR via GitHub GraphQL API. */
export function fetchUnresolvedThreads(prUrl: string): ReviewThread[] {
  const { owner, repo, number } = parsePrUrl(prUrl);

  const query = `
    query($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $number) {
          reviewThreads(first: 100) {
            nodes {
              id
              isResolved
              path
              line
              startLine
              comments(first: 20) {
                nodes {
                  id
                  body
                  author { login }
                  authorAssociation
                  diffHunk
                }
              }
            }
          }
        }
      }
    }
  `;

  // biome-ignore lint/suspicious/noExplicitAny: dynamic GraphQL response
  const data = ghGraphql<any>(query, { owner, repo, number });
  const threads = data?.data?.repository?.pullRequest?.reviewThreads?.nodes;
  if (!Array.isArray(threads)) {
    log.warn("Unexpected GraphQL response shape", { raw: JSON.stringify(data).slice(0, 500) });
    return [];
  }

  const unresolved: ReviewThread[] = [];
  for (const t of threads) {
    if (t.isResolved) continue;
    // biome-ignore lint/suspicious/noExplicitAny: dynamic type
    const comments: ReviewComment[] = (t.comments?.nodes || []).map((c: any) => ({
      id: c.id,
      body: c.body,
      author: c.author?.login || "unknown",
      authorAssociation: c.authorAssociation || "NONE",
      diffHunk: c.diffHunk || "",
    }));
    if (comments.length === 0) continue;
    unresolved.push({
      id: t.id,
      path: t.path || "",
      line: t.line ?? null,
      startLine: t.startLine ?? null,
      comments,
    });
  }

  log.info("Fetched unresolved review threads", {
    total: threads.length,
    unresolved: unresolved.length,
  });
  return unresolved;
}

/** Reply to a review thread on GitHub. Uses the last comment's ID to post a reply. */
export interface ReviewCommentInput {
  path: string;
  line: number;
  body: string;
  side?: "LEFT" | "RIGHT";
}

/**
 * Post a pull request review with inline comments via GitHub GraphQL API.
 * Uses the `addPullRequestReview` mutation to create a review with comments.
 *
 * Every value travels as a GraphQL variable in a JSON body on stdin, so
 * review comment bodies containing quotes, backticks, or other
 * metacharacters are safe.
 */
export function createPullRequestReview(
  prUrl: string,
  comments: ReviewCommentInput[],
  reviewBody: string,
  event: "COMMENT" | "REQUEST_CHANGES" | "APPROVE" = "COMMENT",
): void {
  const { owner, repo, number } = parsePrUrl(prUrl);

  // 1) Fetch the PR node ID and head commit OID
  const prQuery = `
    query($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $number) {
          id
          headRefOid
        }
      }
    }
  `;
  // biome-ignore lint/suspicious/noExplicitAny: dynamic GraphQL response
  const prData = ghGraphql<any>(prQuery, { owner, repo, number });
  const prId = prData?.data?.repository?.pullRequest?.id;
  const commitOid = prData?.data?.repository?.pullRequest?.headRefOid;
  if (!prId || !commitOid) {
    throw new Error(`Could not resolve PR node ID for ${prUrl}`);
  }

  // 2) Build the threads array for the mutation (cap body sizes to stay within API limits)
  const threads = comments.map((c) => ({
    path: c.path,
    line: c.line,
    side: c.side || "RIGHT",
    body: redactSecrets(c.body).slice(0, 65_000),
  }));
  const safeReviewBody = redactSecrets(reviewBody).slice(0, 65_000);

  // 3) Post the review via addPullRequestReview mutation
  const mutation = `
    mutation($prId: ID!, $commitOid: GitObjectID!, $event: PullRequestReviewEvent!, $body: String!, $threads: [DraftPullRequestReviewThread!]) {
      addPullRequestReview(input: {
        pullRequestId: $prId,
        commitOID: $commitOid,
        event: $event,
        body: $body,
        threads: $threads
      }) {
        pullRequestReview {
          id
          state
        }
      }
    }
  `;

  try {
    // Variables go in the JSON body, so `threads` arrives as a real array
    // (gh's `-F threads=<json>` sent it as a string).
    ghGraphql(mutation, { prId, commitOid, event, body: safeReviewBody, threads }, 60_000);
    log.info("Created pull request review", {
      prUrl,
      event,
      commentCount: comments.length,
    });
  } catch (err: unknown) {
    log.error("Failed to create pull request review", {
      prUrl,
      error: (err as Error).message,
    });
    throw err;
  }
}

export function replyToThread(prUrl: string, thread: ReviewThread, body: string): void {
  parsePrUrl(prUrl);
  const lastComment = thread.comments[thread.comments.length - 1];
  if (!lastComment) return;

  // The GraphQL mutation takes the thread node ID directly (REST would need
  // the comment's database ID).
  const mutation = `
    mutation($threadId: ID!, $body: String!) {
      addPullRequestReviewThreadReply(input: {
        pullRequestReviewThreadId: $threadId,
        body: $body
      }) {
        comment { id }
      }
    }
  `;

  try {
    ghGraphql(mutation, { threadId: thread.id, body: redactSecrets(body).slice(0, 65_000) });
    log.info("Replied to review thread", {
      threadId: thread.id,
      path: thread.path,
      line: thread.line,
    });
  } catch (err: unknown) {
    log.warn("Failed to reply to review thread", {
      threadId: thread.id,
      error: (err as Error).message,
    });
  }
}
