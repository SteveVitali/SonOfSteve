import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runLocalChecks } from "./runJob.js";

afterEach(() => vi.unstubAllEnvs());

describe("runLocalChecks", () => {
  it("runs the repo's commands without the worker's credentials", async () => {
    vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-secret");
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-secret");
    vi.stubEnv("SOS_INTERNAL_API_TOKEN", "internal-secret");
    // Stands in for a test script the agent rewrote to print credentials.
    const print = "console.log(Object.values(process.env).filter((v) => v.endsWith('-secret')))";
    const leak = [process.execPath, "-e", print];
    const result = await runLocalChecks(tmpdir(), { lint: leak, test_fast: leak }, "fast");
    expect(result.ok).toBe(true);
    expect(result.summary).not.toContain("secret");
  });

  it("still finds commands on PATH and reports failures", async () => {
    const result = await runLocalChecks(
      tmpdir(),
      { lint: ["node", "-e", "process.exit(3)"] },
      "fast",
    );
    expect(result.ok).toBe(false);
    expect(result.summary).toContain("Lint: FAIL");
  });
});
