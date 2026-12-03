import { type Db, MongoClient } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitHubPrDoc } from "../../shared/githubTypes.js";
import { _setTestDb } from "../mongo.js";

// A fake GitHub: `prs` is what GitHub knows, `search` answers search queries.
const gh = vi.hoisted(() => ({
  prs: new Map<string, FakePr>(),
  search: vi.fn(),
  pullsGet: vi.fn(),
  listReviews: vi.fn(),
  listReviewComments: vi.fn(),
}));

interface FakePr {
  repo: string;
  number: number;
  state: "open" | "closed";
  created_at: string;
  updated_at: string;
  closed_at?: string;
  merged_at?: string;
  requested_reviewers?: string[];
}

vi.mock("./octokitClient.js", () => ({
  getOctokit: () => ({
    rest: { search: { issuesAndPullRequests: gh.search } },
    pulls: {
      get: gh.pullsGet,
      listReviews: gh.listReviews,
      listReviewComments: gh.listReviewComments,
    },
  }),
  getRateLimitBudget: () => ({
    acquireSearch: async () => {},
    canSpendRest: () => true,
    consumeRest: () => {},
  }),
  updateBudgetFromResponse: () => {},
}));

vi.mock("./syncEventLog.js", () => ({
  writeSyncLog: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./githubConfig.js", () => ({
  resolveGitHubConfig: vi.fn().mockResolvedValue({ username: "me" }),
}));

import { getPrsCollection, getSyncChunk } from "./githubRepo.js";
import { syncChunk, syncOpenPrs } from "./prSyncer.js";

const ORG = "acme";
const T0 = Date.parse("2025-06-01T00:00:00Z");
const HOUR = 3_600_000;
const at = (hours: number) => new Date(T0 + hours * HOUR);

let mongod: MongoMemoryServer;
let client: MongoClient;
let db: Db;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  client = new MongoClient(mongod.getUri());
  await client.connect();
  db = client.db("test_pr_syncer");
  _setTestDb(db);
});

afterAll(async () => {
  await client.close();
  await mongod.stop();
});

beforeEach(async () => {
  await db.collection("github_prs").deleteMany({});
  await db.collection("github_sync_chunks").deleteMany({});
  gh.prs.clear();
  vi.clearAllMocks();
  gh.pullsGet.mockImplementation(
    async (args: { owner: string; repo: string; pull_number: number }) => {
      const pr = gh.prs.get(`${args.owner}/${args.repo}#${args.pull_number}`);
      // Octokit's RequestError carries the HTTP status
      if (!pr) throw Object.assign(new Error("Not Found"), { status: 404 });
      return { headers: {}, data: toDetail(pr) };
    },
  );
  gh.listReviews.mockResolvedValue({ headers: {}, data: [] });
  gh.listReviewComments.mockResolvedValue({ headers: {}, data: [] });
  gh.search.mockResolvedValue(searchResponse([]));
});

function toDetail(pr: FakePr) {
  return {
    state: pr.state,
    created_at: pr.created_at,
    updated_at: pr.updated_at,
    closed_at: pr.closed_at ?? null,
    merged_at: pr.merged_at ?? null,
    additions: 10,
    deletions: 2,
    changed_files: 1,
    head: { ref: "feature" },
    base: { ref: "main" },
    draft: false,
    body: "",
    requested_reviewers: (pr.requested_reviewers ?? []).map((login) => ({ login })),
  };
}

function toSearchItem(pr: FakePr) {
  return {
    number: pr.number,
    title: `PR ${pr.number}`,
    state: pr.state,
    user: { login: "author" },
    labels: [],
    created_at: pr.created_at,
    updated_at: pr.updated_at,
    closed_at: pr.closed_at ?? null,
    pull_request: { merged_at: pr.merged_at ?? null },
    repository_url: `https://api.github.com/repos/${pr.repo}`,
  };
}

function searchResponse(items: FakePr[], totalCount = items.length) {
  return { headers: {}, data: { total_count: totalCount, items: items.map(toSearchItem) } };
}

/** A stored PR doc, as an earlier sync would have left it. */
function storedPr(number: number, fields: Partial<GitHubPrDoc>): GitHubPrDoc {
  return {
    _id: `${ORG}/app#${number}`,
    org: ORG,
    repo: `${ORG}/app`,
    number,
    title: `PR ${number}`,
    author: "author",
    state: "open",
    is_draft: false,
    head_ref: "feature",
    base_ref: "main",
    additions: 1,
    deletions: 1,
    changed_files: 1,
    labels: [],
    created_at: at(0),
    updated_at: at(0),
    requested_reviewers: [],
    reviews: [],
    synced_at: at(0),
    ...fields,
  };
}

const fetchedNumbers = () =>
  gh.pullsGet.mock.calls.map((call) => (call[0] as { pull_number: number }).pull_number).sort();

describe("syncOpenPrs detail refresh", () => {
  it("re-enriches open PRs updated since their detail sync and closed PRs once after they close", async () => {
    await getPrsCollection().insertMany([
      // Open, updated after its detail was fetched: a reviewer was requested since.
      storedPr(1, { updated_at: at(2), detail_synced_at: at(1), requested_reviewers: [] }),
      // Open, unchanged since its detail was fetched.
      storedPr(2, { updated_at: at(0), detail_synced_at: at(1) }),
      // Merged after its detail was fetched: gets one final refresh.
      storedPr(3, {
        state: "merged",
        updated_at: at(2),
        merged_at: at(2),
        closed_at: at(2),
        detail_synced_at: at(1),
      }),
      // Merged before its detail was fetched, commented on later: left alone.
      storedPr(4, {
        state: "merged",
        updated_at: at(3),
        merged_at: at(0),
        closed_at: at(0),
        detail_synced_at: at(1),
      }),
    ]);
    const common = { repo: `${ORG}/app`, created_at: at(0).toISOString() };
    gh.prs.set(`${ORG}/app#1`, {
      ...common,
      number: 1,
      state: "open",
      updated_at: at(2).toISOString(),
      requested_reviewers: ["Bob"],
    });
    gh.prs.set(`${ORG}/app#3`, {
      ...common,
      number: 3,
      state: "closed",
      updated_at: at(2).toISOString(),
      merged_at: at(2).toISOString(),
      closed_at: at(2).toISOString(),
    });

    await syncOpenPrs("token", ORG, at(1));

    expect(fetchedNumbers()).toEqual([1, 3]);
    const pr1 = await getPrsCollection().findOne({ _id: `${ORG}/app#1` });
    expect(pr1?.requested_reviewers).toEqual(["bob"]);
    expect(pr1?.detail_synced_at?.getTime()).toBeGreaterThan(at(2).getTime());

    // Nothing changed on GitHub since, so the next run fetches nothing.
    gh.pullsGet.mockClear();
    await syncOpenPrs("token", ORG, at(1));
    expect(gh.pullsGet).not.toHaveBeenCalled();
  });
});

describe("syncChunk search cap", () => {
  /** One PR created (and still open) on each given day. */
  function prsCreatedOn(days: string[]): FakePr[] {
    return days.map((day, i) => ({
      repo: `${ORG}/app`,
      number: 100 + i,
      state: "open",
      created_at: `${day}T12:00:00Z`,
      updated_at: `${day}T12:00:00Z`,
    }));
  }

  /**
   * Answer `created:` searches from `prs`, reporting a total over the cap
   * when `isCapped` says so for the range. Merged and closed searches
   * return nothing.
   */
  function answerSearches(prs: FakePr[], isCapped: (start: string, end: string) => boolean) {
    for (const pr of prs) gh.prs.set(`${pr.repo}#${pr.number}`, pr);
    gh.search.mockImplementation(async ({ q }: { q: string }) => {
      const match = q.match(/ created:(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/);
      if (!match) return searchResponse([]);
      const [, start, end] = match;
      const inRange = prs.filter((pr) => {
        const day = pr.created_at.slice(0, 10);
        return day >= start && day <= end;
      });
      return isCapped(start, end) ? searchResponse(inRange, 1500) : searchResponse(inRange);
    });
  }

  const createdRanges = () =>
    gh.search.mock.calls
      .map((call) => (call[0] as { q: string }).q.match(/ created:(\S+)$/)?.[1])
      .filter(Boolean);

  it("splits a capped date range and marks the chunk complete once every half fits", async () => {
    const prs = prsCreatedOn(["2024-01-03", "2024-01-20"]);
    // Only the whole 28-day range is over the cap.
    answerSearches(prs, (start, end) => start === "2024-01-01" && end === "2024-01-28");

    await syncChunk("token", ORG, "2024-01-01", "2024-01-29");

    expect(createdRanges()).toEqual([
      "2024-01-01..2024-01-28",
      "2024-01-01..2024-01-14",
      "2024-01-15..2024-01-28",
    ]);
    expect(await getPrsCollection().countDocuments({ org: ORG })).toBe(2);
    const chunk = await getSyncChunk(`prs:${ORG}:2024-01-01..2024-01-29`);
    expect(chunk?.status).toBe("complete");
    expect(chunk?.total_items).toBe(2);
  });

  it("marks the chunk partial, not complete, when a single day is over the cap", async () => {
    const prs = prsCreatedOn(["2024-01-03", "2024-01-10", "2024-01-20"]);
    // Any range containing Jan 10 is over the cap, down to the day itself.
    answerSearches(prs, (start, end) => start <= "2024-01-10" && end >= "2024-01-10");

    await syncChunk("token", ORG, "2024-01-01", "2024-01-29");

    expect(createdRanges()).toContain("2024-01-10..2024-01-10");
    // Everything outside the capped day is still fetched.
    expect(await getPrsCollection().countDocuments({ org: ORG })).toBe(3);
    const chunk = await getSyncChunk(`prs:${ORG}:2024-01-01..2024-01-29`);
    expect(chunk?.status).toBe("partial");
    expect(chunk?.error).toContain("2024-01-10 (created)");
  });
});

describe("syncOpenPrs after a capped incremental search", () => {
  const openPr = (number: number): FakePr => ({
    repo: `${ORG}/app`,
    number,
    state: "open",
    created_at: at(0).toISOString(),
    updated_at: at(0).toISOString(),
  });

  /** Incremental search over the cap; the open sweep returns `open`. */
  function capIncrementalSearch(open: FakePr[]) {
    gh.search.mockImplementation(async ({ q }: { q: string }) => {
      if (q.includes("updated:>=")) return searchResponse([openPr(99)], 1500);
      if (q.endsWith("is:open")) return searchResponse(open);
      return searchResponse([]);
    });
  }

  it("refreshes stored open PRs the open-PR sweep didn't return", async () => {
    await getPrsCollection().insertMany([
      storedPr(1, { detail_synced_at: at(1) }),
      storedPr(2, { detail_synced_at: at(1) }),
    ]);
    gh.prs.set(`${ORG}/app#1`, openPr(1));
    // Merged during the gap, so the open sweep no longer returns it.
    gh.prs.set(`${ORG}/app#2`, {
      ...openPr(2),
      state: "closed",
      updated_at: at(5).toISOString(),
      merged_at: at(5).toISOString(),
      closed_at: at(5).toISOString(),
    });
    capIncrementalSearch([openPr(1)]);

    await syncOpenPrs("token", ORG, at(1));

    expect(fetchedNumbers()).toEqual([2]);
    const pr2 = await getPrsCollection().findOne({ _id: `${ORG}/app#2` });
    expect(pr2?.state).toBe("merged");
    expect(pr2?.merged_at).toEqual(at(5));
    expect(pr2?.closed_at).toEqual(at(5));
    expect(pr2?.detail_synced_at).toBeInstanceOf(Date);
  });

  it("leaves stored open PRs alone after an uncapped incremental search", async () => {
    await getPrsCollection().insertOne(storedPr(2, { detail_synced_at: at(1) }));
    gh.search.mockResolvedValue(searchResponse([openPr(1)]));
    gh.prs.set(`${ORG}/app#1`, openPr(1));

    await syncOpenPrs("token", ORG, at(1));

    expect(fetchedNumbers()).toEqual([1]);
    const pr2 = await getPrsCollection().findOne({ _id: `${ORG}/app#2` });
    expect(pr2?.state).toBe("open");
    expect(pr2?.detail_synced_at).toEqual(at(1));
  });

  it("stops refetching a missing PR that GitHub no longer has", async () => {
    await getPrsCollection().insertOne(storedPr(3, { detail_synced_at: at(1) }));
    capIncrementalSearch([]);

    await syncOpenPrs("token", ORG, at(1));
    expect(fetchedNumbers()).toEqual([3]);

    // A later, uncapped run doesn't spend a call on it again.
    gh.pullsGet.mockClear();
    gh.search.mockResolvedValue(searchResponse([]));
    await syncOpenPrs("token", ORG, at(1));
    expect(gh.pullsGet).not.toHaveBeenCalled();
  });
});
