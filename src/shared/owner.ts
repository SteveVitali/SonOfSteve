import type { JobDoc } from "./types.js";

/**
 * The one ID all jobs are queued under and workers poll for.
 *
 * Server and worker both call this, so they agree without extra configuration.
 * It is a queue key, not an identity: who is trusted on Slack or Discord is
 * decided per platform (see server/auth/chatAccess.ts), and who asked for a job
 * is stored separately on the job.
 */
export const DEFAULT_OWNER_ID = "owner";

export function resolveJobOwner(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.SOS_OWNER_ID ||
    env.SOS_REQUESTED_BY_SLACK_USER || // deprecated alias
    env.SOS_SLACK_JOB_OWNER ||
    env.SOS_DISCORD_JOB_OWNER ||
    DEFAULT_OWNER_ID
  );
}

/** The Slack user ID trusted as the owner; empty = nobody is. */
export function resolveSlackOwner(env: NodeJS.ProcessEnv = process.env): string {
  return env.SOS_SLACK_JOB_OWNER || env.SOS_REQUESTED_BY_SLACK_USER || env.SOS_OWNER_ID || "";
}

/** The Discord user ID trusted as the owner; empty = nobody is. */
export function resolveDiscordOwner(env: NodeJS.ProcessEnv = process.env): string {
  return env.SOS_DISCORD_JOB_OWNER || env.SOS_OWNER_ID || "";
}

/** Who asked for a job. Not `requested_by`, which is the queue every job shares. */
export function jobRequester(
  job: Pick<JobDoc, "requested_by" | "slack_requester" | "discord_requester">,
): string {
  return job.slack_requester || job.discord_requester || job.requested_by;
}
