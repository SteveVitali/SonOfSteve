import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runClaude } from "./claude.js";
import { type FakeCli, installFakeCli } from "./fakeCli.testutil.js";
import type { RepoEntry } from "./repoRegistry.js";

const STREAM = [
  { type: "system", subtype: "init", model: "fake-model" },
  { type: "assistant", message: { content: [{ type: "text", text: "Reading files… " }] } },
  { type: "result", result: "Final summary: fixed it.", total_cost_usd: 0.01, num_turns: 2 },
]
  .map((o) => JSON.stringify(o))
  .join("\n");

const repo: RepoEntry = {
  id: "octo-repo",
  clone: "git@github.com:octo-org/octo-repo.git",
  default_branch: "main",
  max_worktrees: 1,
  clean_mode: "light",
};

describe("runClaude (fake claude on PATH)", () => {
  let fake: FakeCli;

  beforeEach(() => {
    fake = installFakeCli({ claude: { "": `${STREAM}\n` } });
    process.env.SLACK_BOT_TOKEN = "xoxb-test-should-not-pass";
    process.env.SOS_INTERNAL_API_TOKEN = "internal-should-not-pass";
    delete process.env.SOS_AGENT_PERMISSIONS;
  });

  afterEach(() => {
    fake.restore();
    delete process.env.SLACK_BOT_TOKEN;
    delete process.env.SOS_INTERNAL_API_TOKEN;
  });

  it("spawns contained: no bypass flag, prompt on stdin, allowlisted env", async () => {
    const task = "Fix the `login` bug $(id)";
    const result = await runClaude(fake.dir, task, repo);

    expect(result.success).toBe(true);
    expect(result.resultText).toBe("Final summary: fixed it.");
    expect(result.cost_usd).toBe(0.01);

    const [call] = fake.calls();
    expect(call.argv).not.toContain("--dangerously-skip-permissions");
    expect(call.argv).toEqual(
      expect.arrayContaining(["--permission-mode", "acceptEdits", "--strict-mcp-config"]),
    );
    expect(call.argv[call.argv.indexOf("--setting-sources") + 1]).toBe("user");
    // The task travels on stdin, not as an argv path for the model to go read.
    expect(call.stdin).toContain(task);
    expect(call.argv.join(" ")).not.toContain(task);
    expect(call.envKeys).toContain("PATH");
    expect(call.envKeys).not.toContain("SLACK_BOT_TOKEN");
    expect(call.envKeys).not.toContain("SOS_INTERNAL_API_TOKEN");
  });

  it("fails fast with a clear reason when the CLI is missing", async () => {
    const emptyBin = mkdtempSync(path.join(tmpdir(), "sos-nobin-"));
    const oldPath = process.env.PATH;
    process.env.PATH = emptyBin;
    try {
      const result = await runClaude(fake.dir, "task", repo);
      expect(result.success).toBe(false);
      expect(result.summary).toMatch(/not found on PATH/);
      // The log is flushed before the run resolves, so cleanup right after is safe.
      expect(existsSync(result.logPath)).toBe(true);
    } finally {
      process.env.PATH = oldPath;
      rmSync(emptyBin, { recursive: true, force: true });
    }
  });

  it("still finishes when the log file cannot be written", async () => {
    // A directory where the log file should go makes the stream fail to open.
    mkdirSync(path.join(fake.dir, ".sonofsteve", "claude.log"), { recursive: true });
    const result = await runClaude(fake.dir, "task", repo);
    expect(result.success).toBe(true);
    expect(result.resultText).toBe("Final summary: fixed it.");
  });
});
