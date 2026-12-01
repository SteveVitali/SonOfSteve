import { beforeEach, describe, expect, it, vi } from "vitest";

const findJobByTaskId = vi.fn();
const queryJobs = vi.fn();
vi.mock("../jobs/jobService.js", () => ({
  cancel: vi.fn(),
  confirmJob: vi.fn(),
  createJobFromSlack: vi.fn(),
  createJobFromWeb: vi.fn(),
  createRespondToCommentsJob: vi.fn(),
  findJobByTaskId: (...a: unknown[]) => findJobByTaskId(...a),
  promotePr: vi.fn(),
  queryJobs: (...a: unknown[]) => queryJobs(...a),
  retry: vi.fn(),
}));
vi.mock("../github/mongoFormatting.js", () => ({ formatInstantQueryFromMongo: vi.fn() }));
vi.mock("../github/mongoQueries.js", () => ({ executeInstantQueryFromMongo: vi.fn() }));
vi.mock("../github/recapService.js", () => ({ executeRecapInline: vi.fn() }));
vi.mock("./researchExecutor.js", () => ({ executeResearch: vi.fn() }));
vi.mock("./routingConfig.js", () => ({
  getRoutingConfig: vi.fn(() => ({ actions: {}, custom_actions: {} })),
  initRoutingConfig: vi.fn(),
}));

const { resolveTaskId } = await import("./executors.js");

describe("resolveTaskId", () => {
  beforeEach(() => {
    findJobByTaskId.mockReset().mockResolvedValue(null);
    queryJobs.mockReset().mockResolvedValue({
      jobs: [
        { task_id: "abcdef12-0000-0000-0000-000000000001" },
        { task_id: "abcdef99-0000-0000-0000-000000000002" },
        { task_id: "123456ff-0000-0000-0000-000000000003" },
      ],
    });
  });

  it("returns exact matches", async () => {
    findJobByTaskId.mockResolvedValue({ task_id: "x" });
    expect(await resolveTaskId("x")).toBe("x");
  });

  it("rejects prefixes shorter than 6 characters", async () => {
    expect(await resolveTaskId("1234")).toBeNull();
    expect(await resolveTaskId("a")).toBeNull();
  });

  it("rejects ambiguous prefixes and accepts unique ones", async () => {
    expect(await resolveTaskId("abcdef")).toBeNull();
    expect(await resolveTaskId("abcdef12")).toBe("abcdef12-0000-0000-0000-000000000001");
    expect(await resolveTaskId("`123456…`")).toBe("123456ff-0000-0000-0000-000000000003");
  });
});
