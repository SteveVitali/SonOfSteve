/**
 * MongoDB-backed GitHub instant query implementations.
 *
 * Replaces the old gh-CLI-based queries.ts. All data comes from the
 * github_prs and github_org_members collections populated by the
 * GitHubSyncService.
 */

import type { GitHubPrDoc } from "../../shared/githubTypes.js";
import { createLogger } from "../../shared/logger.js";
import type { GithubQueryType } from "../../shared/types.js";
import { resolveGitHubConfig } from "../githubSync/githubConfig.js";
import {
  getChunkStats,
  getOrgMembersCollection,
  getPrsCollection,
  getSyncCursor,
} from "../githubSync/githubRepo.js";

const log = createLogger("server:github:mongoQueries");

// --- Public types ---

export interface SyncReadiness {
  hasPrData: boolean;
  hasTeamData: boolean;
  backfillPercent: number;
  lastHotSync?: Date;
}

export interface InstantQueryResult {
  queryType: GithubQueryType;
  prs: GitHubPrDoc[];
  syncStatus: SyncReadiness;
}

export const GITHUB_ORG_NOT_CONFIGURED =
  "No GitHub org configured. Set SOS_GITHUB_ORG (or Settings → GitHub) and SOS_GITHUB_TOKEN.";

// --- Main entry point ---

export async function executeInstantQueryFromMongo(
  queryType: GithubQueryType,
  params: {
    githubUsername?: string;
    org?: string;
    team_slug?: string;
    time_range?: string;
  },
): Promise<InstantQueryResult> {
  const config = await resolveGitHubConfig();
  const org = (params.org || config.org).toLowerCase();
  if (!org) throw new Error(GITHUB_ORG_NOT_CONFIGURED);
  const username = (params.githubUsername || config.username || "").toLowerCase();
  const teamSlug = params.team_slug || config.teamSlug;

  const prs = await runQuery(queryType, org, username, teamSlug, params.time_range);
  const syncStatus = await getSyncReadiness(org);

  log.debug("Instant query executed", {
    queryType,
    org,
    resultCount: prs.length,
    backfillPercent: syncStatus.backfillPercent,
  });

  return { queryType, prs, syncStatus };
}

// --- Query implementations ---

async function runQuery(
  queryType: GithubQueryType,
  org: string,
  username: string,
  teamSlug: string,
  timeRange?: string,
): Promise<GitHubPrDoc[]> {
  switch (queryType) {
    case "my_review_requests":
      return myReviewRequests(org, username);
    case "my_open_prs":
      return myOpenPrs(org, username);
    case "my_merged_prs":
      return myMergedPrs(org, username, timeRange);
    case "team_open_prs":
      return teamOpenPrs(org, teamSlug);
    case "team_review_requests":
      return teamReviewRequests(org, teamSlug);
    default:
      throw new Error(`Unknown instant query type: ${queryType}`);
  }
}

async function myReviewRequests(org: string, username: string): Promise<GitHubPrDoc[]> {
  return getPrsCollection()
    .find({ org, state: "open", requested_reviewers: username })
    .sort({ updated_at: -1 })
    .limit(100)
    .toArray();
}

async function myOpenPrs(org: string, username: string): Promise<GitHubPrDoc[]> {
  return getPrsCollection()
    .find({ org, state: "open", author: username })
    .sort({ updated_at: -1 })
    .limit(100)
    .toArray();
}

async function myMergedPrs(
  org: string,
  username: string,
  timeRange?: string,
): Promise<GitHubPrDoc[]> {
  return getPrsCollection()
    .find({
      org,
      state: "merged",
      author: username,
      merged_at: mergedAtFilter(parseTimeRange(timeRange)),
    })
    .sort({ merged_at: -1 })
    .limit(100)
    .toArray();
}

async function teamOpenPrs(org: string, teamSlug: string): Promise<GitHubPrDoc[]> {
  const members = await getTeamMemberLogins(org, teamSlug);
  if (members.length === 0) return [];
  return getPrsCollection()
    .find({ org, state: "open", author: { $in: members } })
    .sort({ updated_at: -1 })
    .limit(200)
    .toArray();
}

async function teamReviewRequests(org: string, teamSlug: string): Promise<GitHubPrDoc[]> {
  const members = await getTeamMemberLogins(org, teamSlug);
  if (members.length === 0) return [];
  return getPrsCollection()
    .find({
      org,
      state: "open",
      is_draft: { $ne: true },
      requested_reviewers: { $in: members },
    })
    .sort({ updated_at: -1 })
    .limit(200)
    .toArray();
}

// --- Helpers ---

async function getTeamMemberLogins(org: string, teamSlug: string): Promise<string[]> {
  const members = await getOrgMembersCollection()
    .find({ org: org.toLowerCase(), teams: teamSlug })
    .project<{ _id: string }>({ _id: 1 })
    .toArray();
  return members.map((m) => m._id);
}

/** The period a merged-PR query or recap covers. */
export interface TimeWindow {
  since: Date;
  /** Exclusive end; unset means up to now. */
  until?: Date;
  /** The range actually used, for headers: "14d", "1y" or "2026-01-01..2026-01-31". */
  label: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RANGE_DAYS = 7;
const UNIT_DAYS: Record<string, number> = { d: 1, w: 7, m: 30, y: 365 };

/**
 * Parse the `github` action's `time_range`, in the forms routing-config.default.yaml
 * tells the model to use: a relative range ("7d", "2w", "3m", "1y"; a month is
 * 30 days, a year 365) or an inclusive UTC date range ("2026-01-01..2026-01-31").
 * Anything else gets the default 7 days, and the label says 7d, so a reply never
 * names a range it didn't query.
 */
export function parseTimeRange(timeRange?: string): TimeWindow {
  const input = timeRange?.trim();
  if (input) {
    const window = parseRelativeRange(input) ?? parseDateRange(input);
    if (window) return window;
    log.warn("Unsupported time_range, using the default", { timeRange: input });
  }
  return {
    since: new Date(Date.now() - DEFAULT_RANGE_DAYS * DAY_MS),
    label: `${DEFAULT_RANGE_DAYS}d`,
  };
}

function parseRelativeRange(input: string): TimeWindow | null {
  const match = input.match(/^(\d+)([dwmy])$/);
  if (!match) return null;
  const since = new Date(Date.now() - Number(match[1]) * UNIT_DAYS[match[2]] * DAY_MS);
  // A count too large for a Date gives an invalid one.
  return Number.isNaN(since.getTime()) ? null : { since, label: input };
}

function parseDateRange(input: string): TimeWindow | null {
  const match = input.match(/^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/);
  if (!match) return null;
  const since = utcDay(match[1]);
  const lastDay = utcDay(match[2]);
  if (!since || !lastDay || lastDay < since) return null;
  // The last day is included, so the window ends when the next day starts.
  return { since, until: new Date(lastDay.getTime() + DAY_MS), label: input };
}

/** Midnight UTC on a YYYY-MM-DD date; null for a date that doesn't exist, like 2025-02-30. */
function utcDay(ymd: string): Date | null {
  const day = new Date(`${ymd}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(ymd) ? day : null;
}

/** MongoDB filter on `merged_at` for a window. */
export function mergedAtFilter(window: TimeWindow): { $gte: Date; $lt?: Date } {
  return window.until ? { $gte: window.since, $lt: window.until } : { $gte: window.since };
}

let readinessCache: { org: string; data: SyncReadiness; at: number } | null = null;
const READINESS_TTL_MS = 30_000;

async function getSyncReadiness(org: string): Promise<SyncReadiness> {
  if (
    readinessCache &&
    readinessCache.org === org &&
    Date.now() - readinessCache.at < READINESS_TTL_MS
  ) {
    return readinessCache.data;
  }

  const [prCount, memberCount, chunkStats, cursor] = await Promise.all([
    getPrsCollection().countDocuments({ org }),
    getOrgMembersCollection().countDocuments({ org }),
    getChunkStats(org, "prs"),
    getSyncCursor(org),
  ]);
  const data: SyncReadiness = {
    hasPrData: prCount > 0,
    hasTeamData: memberCount > 0,
    backfillPercent:
      chunkStats.total > 0 ? Math.round((chunkStats.completed / chunkStats.total) * 100) : 0,
    lastHotSync: cursor.last_hot_sync_at,
  };
  readinessCache = { org, data, at: Date.now() };
  return data;
}
