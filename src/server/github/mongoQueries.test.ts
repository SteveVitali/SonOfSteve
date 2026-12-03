import { describe, expect, it, vi } from "vitest";

vi.mock("../githubSync/githubConfig.js", () => ({
  resolveGitHubConfig: vi.fn().mockResolvedValue({ org: "", teamSlug: "", username: "" }),
}));

import {
  executeInstantQueryFromMongo,
  GITHUB_ORG_NOT_CONFIGURED,
  mergedAtFilter,
  parseTimeRange,
} from "./mongoQueries.js";

describe("executeInstantQueryFromMongo", () => {
  it("fails with a setup hint when no org is configured", async () => {
    await expect(executeInstantQueryFromMongo("my_open_prs", {})).rejects.toThrow(
      GITHUB_ORG_NOT_CONFIGURED,
    );
  });
});

describe("parseTimeRange", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const daysAgo = (n: number) => Date.now() - n * DAY;

  it("defaults to 7 days when no input", () => {
    const result = parseTimeRange();
    expect(result.since.getTime()).toBeCloseTo(daysAgo(7), -3);
    expect(result.until).toBeUndefined();
    expect(result.label).toBe("7d");
  });

  it("defaults to 7 days for invalid input, and says so in the label", () => {
    const result = parseTimeRange("foobar");
    expect(result.since.getTime()).toBeCloseTo(daysAgo(7), -3);
    expect(result.label).toBe("7d");
  });

  it("parses days", () => {
    const result = parseTimeRange("14d");
    expect(result.since.getTime()).toBeCloseTo(daysAgo(14), -3);
    expect(result.label).toBe("14d");
  });

  it("parses weeks", () => {
    expect(parseTimeRange("2w").since.getTime()).toBeCloseTo(daysAgo(14), -3);
  });

  it("parses months", () => {
    expect(parseTimeRange("3m").since.getTime()).toBeCloseTo(daysAgo(90), -3);
  });

  it("parses years", () => {
    const result = parseTimeRange("1y");
    expect(result.since.getTime()).toBeCloseTo(daysAgo(365), -3);
    expect(result.until).toBeUndefined();
    expect(result.label).toBe("1y");
  });

  it("handles single digit values", () => {
    expect(parseTimeRange("1d").since.getTime()).toBeCloseTo(daysAgo(1), -3);
  });

  it("parses an inclusive date range", () => {
    const result = parseTimeRange("2025-06-01..2025-07-01");
    expect(result.since.toISOString()).toBe("2025-06-01T00:00:00.000Z");
    // The end date counts, so the bound is the start of the next day.
    expect(result.until?.toISOString()).toBe("2025-07-02T00:00:00.000Z");
    expect(result.label).toBe("2025-06-01..2025-07-01");
  });

  it("accepts a one-day range", () => {
    const result = parseTimeRange("2025-06-01..2025-06-01");
    expect(result.until?.getTime()).toBe(result.since.getTime() + DAY);
  });

  it("rejects dates that don't exist and reversed ranges", () => {
    for (const bad of ["2025-02-30..2025-03-01", "2025-07-01..2025-06-01", "2025-6-1..2025-7-1"]) {
      const result = parseTimeRange(bad);
      expect(result.label).toBe("7d");
      expect(result.until).toBeUndefined();
    }
  });

  it("treats a range too large for a Date as unparseable", () => {
    expect(parseTimeRange("99999999999y").label).toBe("7d");
  });
});

describe("mergedAtFilter", () => {
  it("has an upper bound only when the range has an end", () => {
    const since = new Date("2025-06-01T00:00:00Z");
    const until = new Date("2025-07-02T00:00:00Z");
    expect(mergedAtFilter({ since, label: "7d" })).toEqual({ $gte: since });
    expect(mergedAtFilter({ since, until, label: "x" })).toEqual({ $gte: since, $lt: until });
  });
});
