import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

describe("Claude stream parsing", () => {
  let fake: FakeCli;

  beforeEach(() => {
    fake = installFakeCli({ claude: {} });
  });
  afterEach(() => fake.restore());

  /** Replace the fake `claude` with one that writes these chunks separately. */
  function emit(chunks: Buffer[], exitCode = 0): void {
    const parts = chunks.map((c) => c.toString("base64"));
    const file = path.join(fake.dir, "bin", "claude");
    writeFileSync(
      file,
      `#!/usr/bin/env node
require("node:fs").readFileSync(0);
const parts = ${JSON.stringify(parts)};
(async () => {
  for (const p of parts) {
    process.stdout.write(Buffer.from(p, "base64"));
    await new Promise((r) => setTimeout(r, 60));
  }
  process.exitCode = ${exitCode};
})();
`,
    );
    chmodSync(file, 0o755);
  }
  const line = (o: unknown) => `${JSON.stringify(o)}\n`;
  const result = (extra: object = {}) =>
    line({ type: "result", subtype: "success", result: "Done.", ...extra });

  it("keeps characters whole when a chunk ends in the middle of one", async () => {
    const bytes = Buffer.from(result({ result: "Fixed the café 🤖 bug." }));
    const cut = bytes.indexOf(Buffer.from("🤖")) + 2;
    emit([bytes.subarray(0, cut), bytes.subarray(cut)]);
    const r = await runClaude(fake.dir, "task", repo);
    expect(r.resultText).toBe("Fixed the café 🤖 bug.");
  });

  it("joins lines split across chunks and reads a last line without a newline", async () => {
    const text = result({ num_turns: 4, total_cost_usd: 0.5 }).trimEnd();
    emit([Buffer.from(text.slice(0, 20)), Buffer.from(text.slice(20))]);
    const r = await runClaude(fake.dir, "task", repo);
    expect(r).toMatchObject({ success: true, resultText: "Done.", num_turns: 4, cost_usd: 0.5 });
  });

  it("reads cache usage from nested and top-level results", async () => {
    const usage = {
      input_tokens: 0,
      cache_read_input_tokens: 2048,
      cache_creation_input_tokens: 300,
      cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 100 },
    };
    for (const fields of [{ usage }, usage]) {
      emit([Buffer.from(result(fields))]);
      expect(await runClaude(fake.dir, "task", repo)).toMatchObject({
        input_tokens: 0,
        cache_read_input_tokens: 2048,
        cache_creation_input_tokens: 300,
        cache_creation_1h_input_tokens: 100,
      });
    }
  });

  it("reads usage, model and timing, nested or at the top level", async () => {
    emit([
      Buffer.from(line({ type: "system", subtype: "init", model: "claude-x" })),
      Buffer.from(result({ usage: { input_tokens: 7, output_tokens: 3 }, duration_ms: 12 })),
    ]);
    expect(await runClaude(fake.dir, "task", repo)).toMatchObject({
      model: "claude-x",
      input_tokens: 7,
      output_tokens: 3,
      duration_ms: 12,
    });
    emit([Buffer.from(result({ input_tokens: 9, output_tokens: 1, cost_usd: 0.1 }))]);
    expect(await runClaude(fake.dir, "task", repo)).toMatchObject({
      input_tokens: 9,
      output_tokens: 1,
      cost_usd: 0.1,
    });
  });

  it("survives lines that aren't JSON, and unknown events", async () => {
    emit([
      Buffer.from("warning: something\nnull\n[1]\n{broken\n"),
      Buffer.from(line({ type: "new_event", data: 1 })),
      Buffer.from(result()),
    ]);
    const r = await runClaude(fake.dir, "task", repo);
    expect(r).toMatchObject({ success: true, resultText: "Done." });
    expect(r.fullText).toContain("warning: something");
  });

  it("fails a run whose result is an error, even with exit code 0", async () => {
    emit([Buffer.from(result({ is_error: true, result: "Credit balance is too low" }))]);
    const r = await runClaude(fake.dir, "task", repo);
    expect(r.success).toBe(false);
    expect(r.summary).toContain("Credit balance is too low");
  });

  it("fails on a non-zero exit code and when there is no output at all", async () => {
    emit([Buffer.from(result())], 1);
    expect((await runClaude(fake.dir, "task", repo)).success).toBe(false);
    emit([], 2);
    expect(await runClaude(fake.dir, "task", repo)).toMatchObject({
      success: false,
      summary: "Claude exited with code 2",
    });
  });
});
