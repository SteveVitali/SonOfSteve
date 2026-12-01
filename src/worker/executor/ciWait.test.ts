import { afterEach, describe, expect, it, vi } from "vitest";
import type { CICheckResult, CIProvider } from "./ci/ciProvider.js";
import { GitHubActionsProvider } from "./ci/githubActions.js";
import { createCIProvider } from "./ci/index.js";
import { type FakeCli, installFakeCli } from "./fakeCli.testutil.js";
import { ciWarning, waitForCI } from "./runJob.js";

function provider(results: CICheckResult[]): CIProvider {
  const poll = vi.fn();
  for (const r of results) poll.mockResolvedValueOnce(r);
  poll.mockResolvedValue(results[results.length - 1]);
  return { name: "fake", pollChecks: poll, getFailureSummary: vi.fn() };
}

const fast = { initialDelayMs: 0, pollIntervalMs: 1 };

describe("waitForCI", () => {
  it("passes on success", async () => {
    const r = await waitForCI(
      provider([{ status: "completed", conclusion: "success" }]),
      "/w",
      "b",
      1000,
      fast,
    );
    expect(r).toMatchObject({ outcome: "passed", success: true });
  });

  it("fails on a failed check", async () => {
    const r = await waitForCI(
      provider([
        { status: "in_progress" },
        { status: "completed", conclusion: "failure", summary: "Failed checks: test" },
      ]),
      "/w",
      "b",
      1000,
      fast,
    );
    expect(r).toMatchObject({ outcome: "failed", success: false, summary: "Failed checks: test" });
  });

  it("tolerates a transient read error but reports persistent ones as errors, not pending", async () => {
    const transient = await waitForCI(
      provider([
        { status: "error", summary: "network" },
        { status: "completed", conclusion: "success" },
      ]),
      "/w",
      "b",
      1000,
      fast,
    );
    expect(transient.outcome).toBe("passed");

    const persistent = await waitForCI(
      provider([{ status: "error", summary: "gh: not logged in" }]),
      "/w",
      "b",
      1000,
      fast,
    );
    expect(persistent.outcome).toBe("error");
    expect(persistent.summary).toContain("gh: not logged in");
  });

  it("times out", async () => {
    const r = await waitForCI(provider([{ status: "in_progress" }]), "/w", "b", 20, fast);
    expect(r.outcome).toBe("timed_out");
  });
});

describe("ciWarning", () => {
  const base = {
    fixEnabled: true,
    attempts: 0,
    summary: "Couldn't read CI status: x",
    timeoutMinutes: 10,
  };
  it("never lets a red or unknown CI pass silently", () => {
    expect(ciWarning("passed", base)).toBe("");
    expect(ciWarning("failed", { ...base, fixEnabled: false })).toContain(
      "automatic CI fixing is off",
    );
    expect(ciWarning("failed", base)).toContain("SOS_MAX_CI_FIX_ATTEMPTS=0");
    expect(ciWarning("failed", { ...base, attempts: 2 })).toContain("after 2 fix attempt(s)");
    expect(ciWarning("timed_out", base)).toContain("10 minutes");
    expect(ciWarning("error", base)).toContain("Couldn't read CI status");
  });
});

describe("GitHub Actions provider (fake gh)", () => {
  let fake: FakeCli;
  afterEach(() => fake.restore());

  it("treats empty gh output (checks not registered yet) as pending", async () => {
    fake = installFakeCli({ gh: {} });
    // The fake prints nothing and exits 0 → empty output → pending.
    expect((await new GitHubActionsProvider().pollChecks(fake.dir, "b")).status).toBe("pending");
  });

  it("reports a missing gh as an error", async () => {
    fake = installFakeCli({});
    const oldPath = process.env.PATH;
    process.env.PATH = "/nonexistent";
    try {
      const r = await new GitHubActionsProvider().pollChecks(fake.dir, "b");
      expect(r.status).toBe("error");
    } finally {
      process.env.PATH = oldPath;
    }
  });
});

describe("createCIProvider", () => {
  it("no longer offers the Jenkins stub (which reported every build as passing)", () => {
    expect(createCIProvider("jenkins")).toBeNull();
    expect(createCIProvider("github_actions")?.name).toBe("github_actions");
  });
});
