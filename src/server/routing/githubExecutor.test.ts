import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandContext } from "../slack/commandExecutor.js";
import type { RoutedAction } from "../slack/messageRouter.js";
import type { GithubQueryExecution } from "./routingTypes.js";

const mockInstantQuery = vi.fn();
vi.mock("../github/mongoQueries.js", () => ({
  executeInstantQueryFromMongo: (...args: unknown[]) => mockInstantQuery(...args),
}));

const mockRecap = vi.fn();
vi.mock("../github/recapService.js", () => ({
  executeRecapInline: (...args: unknown[]) => mockRecap(...args),
}));

vi.mock("../github/mongoFormatting.js", () => ({
  formatInstantQueryFromMongo: vi.fn(() => "formatted"),
}));

// context.ts imports the job service, which needs MongoDB.
vi.mock("../jobs/jobService.js", () => ({
  findJobByTaskId: vi.fn(),
  queryJobs: vi.fn(),
}));

import { initExecutorLLM } from "./executors/context.js";
import { executeGithubQuery } from "./executors/github.js";

const execDef: GithubQueryExecution = { type: "github_query" };

function makeAction(args: Record<string, unknown>): RoutedAction {
  return { command: "github", args, reply: "" };
}

/** The chat platforms put the env defaults (SOS_GITHUB_*) in the context. */
function makeCtx(): CommandContext {
  return {
    userId: "U1",
    ownerId: "U1",
    source: "slack",
    eventId: "evt1",
    githubOrg: "env-org",
    githubTeamSlug: "env-team",
    githubUsername: "env-user",
  };
}

describe("executeGithubQuery: config precedence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockInstantQuery.mockResolvedValue({
      queryType: "team_open_prs",
      prs: [],
      syncStatus: { hasPrData: true, hasTeamData: true, backfillPercent: 100 },
    });
    mockRecap.mockResolvedValue("recap");
    // biome-ignore lint/suspicious/noExplicitAny: test mock
    initExecutorLLM({ chat: vi.fn() } as any);
  });

  it("doesn't pass the env defaults as overrides, so Settings win", async () => {
    await executeGithubQuery(makeAction({ query_type: "team_open_prs" }), makeCtx(), execDef);
    const [, params] = mockInstantQuery.mock.calls[0];
    expect(params.org).toBeUndefined();
    expect(params.team_slug).toBeUndefined();
    expect(params.githubUsername).toBeUndefined();
  });

  it("still passes an org or team the user named", async () => {
    await executeGithubQuery(
      makeAction({ query_type: "team_open_prs", org: "acme", team_slug: "web" }),
      makeCtx(),
      execDef,
    );
    const [, params] = mockInstantQuery.mock.calls[0];
    expect(params).toMatchObject({ org: "acme", team_slug: "web" });
  });

  it("doesn't pass the env defaults to recaps either", async () => {
    await executeGithubQuery(makeAction({ query_type: "team_recap" }), makeCtx(), execDef);
    const [queryType, params] = mockRecap.mock.calls[0];
    expect(queryType).toBe("team_recap");
    expect(params.org).toBeUndefined();
    expect(params.team_slug).toBeUndefined();
    expect(params.github_username).toBeUndefined();
  });

  it("doesn't turn a user recap without a username into a recap of the owner", async () => {
    await executeGithubQuery(makeAction({ query_type: "user_recap" }), makeCtx(), execDef);
    const [, params] = mockRecap.mock.calls[0];
    expect(params.github_username).toBeUndefined();
  });
});
