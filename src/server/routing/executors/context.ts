import { createLogger } from "../../../shared/logger.js";
import { redactSecrets } from "../../../shared/redact.js";
import { findJobByTaskId, queryJobs } from "../../jobs/jobService.js";
import type { LLMProvider } from "../../llm/llmProvider.js";
import type { CommandContext } from "../../slack/commandExecutor.js";
import type { RoutedAction } from "../../slack/messageRouter.js";
import type { TemplateContext } from "../template.js";

const log = createLogger("server:routing:executors");

// --- LLM provider for inline recaps ---

let recapLlmProvider: LLMProvider | null = null;
let imageGenProvider: LLMProvider | null = null;

export function initExecutorLLM(provider: LLMProvider): void {
  recapLlmProvider = provider;
  imageGenProvider = provider;
  log.info("Executor LLM provider initialized (inline recaps enabled)");
}

export function getRecapProvider(): LLMProvider | null {
  return recapLlmProvider;
}

export function getImageGenProvider(): LLMProvider | null {
  return imageGenProvider;
}

export function initImageGenProvider(provider: LLMProvider): void {
  imageGenProvider = provider;
  log.info("Image generation provider initialized", {
    supportsImageGen: typeof provider.generateImage === "function",
  });
}

// --- Shared helpers ---

/** Shortest task-ID prefix accepted (task IDs are UUIDs). */
export const MIN_TASK_ID_PREFIX = 6;

/**
 * Resolve a full or partial task ID. A prefix must be at least
 * MIN_TASK_ID_PREFIX characters and match exactly one recent job, so a
 * one-character guess can't select (and cancel or retry) an arbitrary job.
 */
export async function resolveTaskId(partial: string): Promise<string | null> {
  const id = partial
    .trim()
    .replace(/[`…]/g, "")
    .replace(/\.{3}$/, "");
  if (!id) return null;
  const exact = await findJobByTaskId(id);
  if (exact) return exact.task_id;
  if (id.length < MIN_TASK_ID_PREFIX) return null;
  const { jobs } = await queryJobs({ limit: 50 });
  // biome-ignore lint/suspicious/noExplicitAny: dynamic config type
  const matches = jobs.filter((j: any) => j.task_id.startsWith(id));
  return matches.length === 1 ? matches[0].task_id : null;
}

const MAX_CHAT_ERROR_CHARS = 300;
const MAX_CHAT_STDERR_CHARS = 2_000;

/**
 * An error message fit for a chat reply. Errors can carry a provider's raw
 * response body or a secret, and replies go to shared channels (AGENTS.md
 * rule 7): redact secrets, keep one line, and cap the length. Logs keep the
 * full message.
 */
export function chatSafeError(message: string): string {
  const oneLine = redactSecrets(message).replace(/\s+/g, " ").trim();
  return oneLine.length > MAX_CHAT_ERROR_CHARS
    ? `${oneLine.slice(0, MAX_CHAT_ERROR_CHARS)}…`
    : oneLine;
}

/** Redact and cap a custom shell action's stderr, keeping its lines. */
function chatSafeStderr(stderr: string): string {
  const out = redactSecrets(stderr);
  return out.length > MAX_CHAT_STDERR_CHARS ? `${out.slice(0, MAX_CHAT_STDERR_CHARS)}…` : out;
}

export function tplCtx(
  action: RoutedAction,
  ctx: CommandContext,
  extra?: Record<string, unknown>,
): TemplateContext {
  // Every executor's reply_error renders through here, so scrub once for all.
  const safeExtra = { ...extra };
  if (typeof safeExtra.error === "string") safeExtra.error = chatSafeError(safeExtra.error);
  if (typeof safeExtra.stderr === "string") safeExtra.stderr = chatSafeStderr(safeExtra.stderr);
  return {
    args: action.args,
    ctx: {
      github_username: ctx.githubUsername,
      github_org: ctx.githubOrg,
      github_team_slug: ctx.githubTeamSlug,
      user_id: ctx.userId,
      owner_id: ctx.ownerId,
    },
    // No `env` here: server secrets must never be reachable from reply
    // templates. Webhooks opt in to specific variables via `env:`.
    ...safeExtra,
  };
}

/** Every job goes in the owner's queue; who asked is recorded separately. */
export function jobOwnerOf(ctx: CommandContext): string {
  return ctx.jobOwner || ctx.ownerId;
}

/** Copy only the named server env vars (for executions that allowlist them). */
export function pickEnv(names: readonly string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of names ?? []) {
    const val = process.env[name];
    if (val != null) out[name] = val;
  }
  return out;
}

export function appendReply(base: string, extra: string): string {
  if (!base) return extra;
  if (!extra) return base;
  return `${base}\n\n${extra}`;
}
