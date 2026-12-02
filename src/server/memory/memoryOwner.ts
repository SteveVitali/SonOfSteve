/**
 * Whose memory the web API reads and writes.
 *
 * Memory belongs to the bot's owner: episodes are recorded under the owner's
 * Slack or Discord ID (web chat uses the primary owner ID). The web UI is
 * authenticated as the owner, so the owner is derived from server config, never
 * trusted from a request body; a request may only pick among the owner's own IDs.
 */
import { DEFAULT_OWNER_ID } from "../../shared/owner.js";
import type { ServerConfig } from "../config.js";

type OwnerConfig = Pick<ServerConfig, "slackJobOwner" | "discordJobOwner">;

/** Fallback owner key when neither Slack nor Discord is configured (web-only). */
export const WEB_ONLY_OWNER = DEFAULT_OWNER_ID;

/** All IDs the owner's memories may be stored under. */
export function ownerIds(config: OwnerConfig): string[] {
  const ids = [config.slackJobOwner, config.discordJobOwner].filter((id): id is string => !!id);
  return ids.length > 0 ? [...new Set(ids)] : [WEB_ONLY_OWNER];
}

/** The owner ID web chat records and retrieves memory under. */
export function primaryOwnerId(config: OwnerConfig): string {
  return ownerIds(config)[0];
}

/**
 * Whose memory a job reads. Jobs with no chat requester (web, scheduled) carry
 * the job queue's ID, which needn't be the ID memories are stored under. Any
 * other requester keeps their own ID, so allowed users don't read the owner's.
 */
export function memoryOwnerForJob(
  requester: string,
  config: OwnerConfig & Pick<ServerConfig, "jobOwner">,
): string {
  return requester === config.jobOwner ? primaryOwnerId(config) : requester;
}

/**
 * The owner a web request acts on: the requested ID if it's one of the owner's,
 * the primary owner if none was requested, or null if it names someone else.
 */
export function resolveRequestedOwner(requested: unknown, config: OwnerConfig): string | null {
  if (requested === undefined || requested === null || requested === "") {
    return primaryOwnerId(config);
  }
  if (typeof requested !== "string") return null;
  return ownerIds(config).includes(requested) ? requested : null;
}
