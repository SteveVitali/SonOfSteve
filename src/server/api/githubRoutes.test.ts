import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const prsAggregate = vi.fn((_pipeline: unknown[]) => ({ toArray: async () => [] }));
const contributionsAggregate = vi.fn((_pipeline: unknown[]) => ({ toArray: async () => [] }));
const teamMembers = vi.fn(async () => [{ _id: "alice" }, { _id: "bob" }]);
const syncService = {
  getStatus: vi.fn(),
  reconcile: vi.fn(async () => {}),
  triggerTask: vi.fn(async () => true),
};

vi.mock("../githubSync/index.js", () => ({
  detectTokenLogin: vi.fn(async () => ""),
  getChunkStats: vi.fn(async () => ({
    total: 0,
    completed: 0,
    in_progress: 0,
    failed: 0,
    pending: 0,
    total_items: 0,
  })),
  getContributionsCollection: () => ({ aggregate: contributionsAggregate }),
  getGitHubSettings: vi.fn(async () => null),
  getGitHubSyncService: () => syncService,
  getOctokit: vi.fn(),
  getOrgMembersCollection: () => ({
    countDocuments: async () => 2,
    find: () => ({ project: () => ({ toArray: teamMembers }) }),
    findOne: async () => null,
  }),
  getPrsCollection: () => ({ aggregate: prsAggregate, countDocuments: async () => 0 }),
  getRateLimitBudget: () => ({
    getStatus: () => ({
      rest: { remaining: 5000, limit: 5000, resets_at: "" },
      search: { tokens_available: 30, limit: 30 },
      backfill_budget_available: 3500,
    }),
  }),
  getRecentSyncLogs: vi.fn(async () => []),
  getSyncChunksCollection: () => ({ find: () => ({ sort: () => ({ toArray: async () => [] }) }) }),
  getTeamsCollection: () => ({ countDocuments: async () => 1 }),
  invalidateSettingsCache: vi.fn(),
  resolveGitHubConfig: vi.fn(),
  saveGitHubSettings: vi.fn(async () => {}),
  subscribeSyncLog: vi.fn(),
}));

vi.mock("../jobs/jobService.js", () => ({
  queryJobs: vi.fn(async () => ({ jobs: [] })),
}));

import type { ServerConfig } from "../config.js";
import { detectTokenLogin, resolveGitHubConfig, saveGitHubSettings } from "../githubSync/index.js";
import { createGitHubRoutes } from "./githubRoutes.js";

const baseConfig = {
  org: "Octo-Org",
  teamSlug: "",
  username: "",
  token: "ghp_test",
  historyDays: 365,
  chunkDays: 28,
  chunkEpoch: "2024-01-01",
  syncEnabled: true,
  hotIntervalSeconds: 900,
  warmIntervalSeconds: 3600,
  defaultScope: "me" as const,
  contributionRange: "30d",
};

function app() {
  const a = express();
  a.use(express.json());
  a.use(createGitHubRoutes({} as ServerConfig));
  return a;
}

/** The `$match` stage of the last aggregation run on a mocked collection. */
function lastMatch(aggregate: typeof prsAggregate): Record<string, unknown> {
  const pipeline = aggregate.mock.calls.at(-1)?.[0] as Array<{ $match?: Record<string, unknown> }>;
  return pipeline[0].$match ?? {};
}

describe("GitHub Hub routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(resolveGitHubConfig).mockResolvedValue({ ...baseConfig });
    vi.mocked(detectTokenLogin).mockResolvedValue("");
  });

  describe("scope filters", () => {
    it("'me' without a username or a token login matches nothing and says what it needs", async () => {
      const res = await request(app()).get("/prs?scope=me");
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ prs: [], total: 0, scope: "me", needs: "username" });
      expect(lastMatch(prsAggregate).author).toEqual({ $in: [] });
    });

    it("'me' falls back to the login of the token's owner", async () => {
      vi.mocked(detectTokenLogin).mockResolvedValue("OctoCat");
      const res = await request(app()).get("/prs?scope=me");
      expect(res.body.needs).toBeUndefined();
      expect(lastMatch(prsAggregate).author).toBe("octocat");
    });

    it("'team' without a team matches nothing and says what it needs", async () => {
      const res = await request(app()).get("/prs?scope=team");
      expect(res.body).toMatchObject({ prs: [], scope: "team", needs: "team" });
      expect(lastMatch(prsAggregate).author).toEqual({ $in: [] });
    });

    it("'team' with a team filters to its members", async () => {
      const res = await request(app()).get("/prs?scope=team&team=platform");
      expect(res.body.needs).toBeUndefined();
      expect(lastMatch(prsAggregate).author).toEqual({ $in: ["alice", "bob"] });
    });

    it("an explicit author needs neither", async () => {
      const res = await request(app()).get("/prs?scope=me&author=Alice");
      expect(res.body.needs).toBeUndefined();
      expect(lastMatch(prsAggregate).author).toBe("alice");
    });

    it("contributions: 'me' without a username matches nothing and says what it needs", async () => {
      const res = await request(app()).get("/contributions?scope=me");
      expect(res.status).toBe(200);
      expect(res.body.needs).toBe("username");
      expect(lastMatch(contributionsAggregate).login).toEqual({ $in: [] });
    });

    it("contributions: 'team' without a team says what it needs", async () => {
      const res = await request(app()).get("/contributions?scope=team");
      expect(res.body.needs).toBe("team");
      expect(lastMatch(contributionsAggregate).login).toEqual({ $in: [] });
    });
  });

  describe("saved defaults", () => {
    it("PRs use the default scope when none is asked for, and say which", async () => {
      vi.mocked(resolveGitHubConfig).mockResolvedValue({ ...baseConfig, defaultScope: "org" });
      const res = await request(app()).get("/prs");
      expect(res.body.scope).toBe("org");
      expect(lastMatch(prsAggregate).author).toBeUndefined();
    });

    it("contributions use the default scope and range, and say which", async () => {
      vi.mocked(resolveGitHubConfig).mockResolvedValue({
        ...baseConfig,
        defaultScope: "org",
        contributionRange: "90d",
      });
      const res = await request(app()).get("/contributions");
      expect(res.body).toMatchObject({ scope: "org", range: "90d" });
      const since = (lastMatch(contributionsAggregate).date as { $gte: Date }).$gte;
      const days = (Date.now() - new Date(since).getTime()) / 86_400_000;
      expect(Math.round(days)).toBe(90);
    });

    it("POST /settings no longer stores pinned_repos", async () => {
      await request(app())
        .post("/settings")
        .send({ default_scope: "team", contribution_range: "7d", pinned_repos: ["my-app"] });
      expect(saveGitHubSettings).toHaveBeenCalledWith({
        default_scope: "team",
        contribution_range: "7d",
      });
    });
  });

  describe("sync status and control", () => {
    it("POST /settings brings the sync service in line with the new settings", async () => {
      const res = await request(app()).post("/settings").send({ org: "octo-org" });
      expect(res.status).toBe(200);
      expect(syncService.reconcile).toHaveBeenCalled();
    });

    it("POST /sync/trigger answers 409 when nothing would run the task", async () => {
      syncService.triggerTask.mockResolvedValueOnce(false);
      const res = await request(app()).post("/sync/trigger").send({ scope: "prs" });
      expect(res.status).toBe(409);
      expect(res.body.ok).toBeUndefined();
    });

    it("POST /sync/trigger answers ok when the task was queued", async () => {
      const res = await request(app()).post("/sync/trigger").send({ scope: "teams" });
      expect(res.status).toBe(200);
      expect(syncService.triggerTask).toHaveBeenCalledWith("org-sync");
    });

    it("GET /sync-status says whether sync is actually running", async () => {
      syncService.getStatus.mockResolvedValue({
        enabled: true,
        running: false,
        active_task: null,
        tasks: [],
      });
      const res = await request(app()).get("/sync-status");
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ enabled: true, running: false });
    });
  });
});
