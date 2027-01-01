/**
 * The job pipeline end to end: real Git against a local bare remote, with fake
 * `claude` and `gh` executables on PATH. No network, no LLM.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobDoc } from "../../shared/types.js";
import type { WorkerApiClient } from "../apiClient.js";
import type { WorkerConfig } from "../config.js";
import type { CICheckResult, CIProvider } from "./ci/ciProvider.js";
import { type FakeCli, installFakeCli } from "./fakeCli.testutil.js";
import { prTitle } from "./pr.js";
import { runJob } from "./runJob.js";
import { worktreePool } from "./worktreePool.js";

/** The CI provider jobs get; null = none configured. */
let ci: CIProvider | null = null;
vi.mock("./ci/index.js", () => ({ createCIProvider: () => ci }));

const PR_URL = "https://github.com/octo-org/demo/pull/7";
const TASK_ID = "0123456789abcdef";

const RESULT = JSON.stringify({
  type: "result",
  result: "Fixed the greeting.",
  model: "claude-sonnet-4",
  usage: {
    input_tokens: 7,
    cache_read_input_tokens: 4000,
    cache_creation_input_tokens: 200,
    output_tokens: 60,
  },
  total_cost_usd: 0.02,
  num_turns: 2,
});

/** `body` runs in the worktree, in place of the agent. `stdin` is its prompt. */
function installClaude(fake: FakeCli, body: string): void {
  const file = path.join(fake.dir, "bin", "claude");
  writeFileSync(
    file,
    `#!/usr/bin/env node
const fs = require("node:fs");
const stdin = fs.readFileSync(0, "utf8");
${body}
`,
  );
  chmodSync(file, 0o755);
}

const succeed = `process.stdout.write(${JSON.stringify(`${RESULT}\n`)});`;
const edit = `fs.writeFileSync("greeting.txt", "hello, world\\n");`;

describe("runJob (real git, fake claude and gh)", () => {
  let fake: FakeCli;
  let remote: string;
  let repoId: string;
  let clock: NodeJS.Timeout | undefined;
  let n = 0;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
  const remoteBranches = () =>
    git(remote, "for-each-ref", "--format=%(refname:short)", "refs/heads")
      .split("\n")
      .filter((b) => b !== "main");
  const ghCalls = (...prefix: string[]) =>
    fake
      .calls()
      .filter((c) => c.argv.slice(0, prefix.length + 1).join(" ") === ["gh", ...prefix].join(" "));

  function makeApi(status = "RUNNING") {
    return {
      sendEvent: vi.fn().mockResolvedValue(undefined),
      getJobStatus: vi.fn().mockResolvedValue(status),
      complete: vi.fn().mockResolvedValue(undefined),
      awaitApproval: vi.fn().mockResolvedValue(undefined),
      fail: vi.fn().mockResolvedValue(undefined),
      requeue: vi.fn().mockResolvedValue(undefined),
    };
  }

  function writeRegistry(extra = "", lint = ["node", "-e", "process.exit(0)"]): string {
    const file = path.join(fake.dir, "registry.yaml");
    writeFileSync(
      file,
      `repos:
  ${repoId}:
    clone: ${JSON.stringify(remote)}
    default_branch: main
    commands:
      lint: ${JSON.stringify(lint)}
${extra}`,
    );
    return file;
  }

  async function run(
    api: ReturnType<typeof makeApi>,
    job: Partial<JobDoc> = {},
    registry = writeRegistry(),
    maxCiFixAttempts = 0,
  ) {
    const config = {
      workspaceRoot: path.join(fake.dir, "work"),
      repoRegistryPath: registry,
      maxRuntimeMinutes: 5,
      maxCiFixAttempts,
      testLevelDefault: "fast",
      requireLocalTestsBeforePr: false,
      jobKbContext: false,
    } as unknown as WorkerConfig;
    worktreePool.init(config.workspaceRoot);
    await runJob(
      {
        task_id: TASK_ID,
        task_text: "Fix the greeting",
        repo_hint: repoId,
        requested_by: "owner",
        status: "RUNNING",
        source: { type: "web" },
        ...job,
      } as JobDoc,
      "w1",
      config,
      api as unknown as WorkerApiClient,
    );
  }

  const eventTypes = (api: ReturnType<typeof makeApi>) =>
    api.sendEvent.mock.calls.map((c) => c[2] as string);

  beforeEach(() => {
    // Ignore the developer's Git config (signing, hooks) and give commits an identity.
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_SYSTEM", "/dev/null");
    for (const who of ["AUTHOR", "COMMITTER"]) {
      vi.stubEnv(`GIT_${who}_NAME`, "Test");
      vi.stubEnv(`GIT_${who}_EMAIL`, "test@example.com");
    }
    fake = installFakeCli({ gh: { "pr view": "", "pr create": `${PR_URL}\n`, "": "" } });
    // The pool keeps state per repo ID for the whole process.
    repoId = `demo-${process.pid}-${n++}`;
    remote = path.join(fake.dir, "remote.git");
    const seed = path.join(fake.dir, "seed");
    mkdirSync(seed);
    git(fake.dir, "init", "-q", "--bare", "-b", "main", remote);
    git(seed, "init", "-q", "-b", "main");
    writeFileSync(path.join(seed, "greeting.txt"), "helo\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "seed");
    git(seed, "push", "-q", remote, "main");
  });

  afterEach(() => {
    ci = null;
    clearInterval(clock);
    vi.useRealTimers();
    fake.restore();
    vi.unstubAllEnvs();
  });

  it("commits the agent's edit, pushes it, opens a draft PR and waits for approval", async () => {
    installClaude(fake, `${edit}\n${succeed}`);
    const api = makeApi();
    await run(api);

    expect(api.fail).not.toHaveBeenCalled();
    const [branch, ...others] = remoteBranches();
    expect(others).toEqual([]);
    expect(branch).toBe("sos/01234567-fix-the-greeting");
    expect(git(remote, "show", `${branch}:greeting.txt`)).toBe("hello, world");
    // Only the edit is committed, not the worker's own scratch files.
    expect(git(remote, "diff", "--name-only", "main", branch)).toBe("greeting.txt");

    const [create] = ghCalls("pr", "create");
    expect(create.argv).toContain("--draft");
    expect(create.argv[create.argv.indexOf("--base") + 1]).toBe("main");

    expect(api.complete).not.toHaveBeenCalled();
    const [taskId, worker, result] = api.awaitApproval.mock.calls[0];
    expect([taskId, worker]).toEqual([TASK_ID, "w1"]);
    expect(result.pr_urls).toEqual([PR_URL]);
    // The coding run and the self-review run.
    expect(result.metrics.claude).toMatchObject({
      sessions: [
        { cache_read_input_tokens: 4000, cache_creation_input_tokens: 200 },
        { cache_read_input_tokens: 4000, cache_creation_input_tokens: 200 },
      ],
      total_input_tokens: 14,
      total_cache_read_input_tokens: 8000,
      total_cache_creation_input_tokens: 400,
      cost_source: "provider",
    });
    expect(result.metrics.claude.total_cost_usd).toBeCloseTo(0.04);
    expect(eventTypes(api)).toEqual(
      expect.arrayContaining([
        "REPO_RESOLVED",
        "WORKTREE_READY",
        "CLAUDE_FINISHED",
        "LOCAL_CHECKS_FINISHED",
        "SELF_REVIEW_FINISHED",
        "COMMIT_CREATED",
        "BRANCH_PUSHED",
        "PR_CREATED",
        "PR_READY_FOR_APPROVAL",
      ]),
    );
  });

  it("completes the job and requests reviewers when PRs aren't drafts", async () => {
    installClaude(fake, `${edit}\n${succeed}`);
    const api = makeApi();
    const registry = writeRegistry(
      "    pr:\n      draft_by_default: false\n      reviewers_default: [alice]\n",
    );
    await run(api, {}, registry);

    expect(api.awaitApproval).not.toHaveBeenCalled();
    expect(api.complete).toHaveBeenCalledOnce();
    expect(ghCalls("pr", "create")[0].argv).not.toContain("--draft");
    expect(ghCalls("pr", "edit")[0].argv).toEqual(
      expect.arrayContaining(["--add-reviewer", "alice"]),
    );
  });

  it("passes hostile task text through as data", async () => {
    installClaude(fake, `${edit}\n${succeed}`);
    const api = makeApi();
    const marker = path.join(fake.dir, "pwned");
    const task = `Fix it"; touch ${marker}; \`touch ${marker}\` $(touch ${marker}) --web`;
    await run(api, { task_text: task });

    expect(api.awaitApproval).toHaveBeenCalledOnce();
    const [create] = ghCalls("pr", "create");
    expect(create.argv[create.argv.indexOf("--title") + 1]).toBe(prTitle(task));
    expect(create.stdin).toContain(task);
    expect(() => execFileSync("ls", [marker], { stdio: "ignore" })).toThrow();
  });

  it("titles the PR with the job's generated title when there is one", async () => {
    installClaude(fake, `${edit}\n${succeed}`);
    await run(makeApi(), { title: "Fix the greeting typo" });
    const [create] = ghCalls("pr", "create");
    expect(create.argv[create.argv.indexOf("--title") + 1]).toBe("sos: Fix the greeting typo");
  });

  describe("when an agent commits its own work", () => {
    // The agent's sandbox doesn't get the test's Git identity or config.
    const agentCommit = (message: string) =>
      `{ const cp = require("node:child_process"); cp.execFileSync("git", ["add", "-A"]); cp.execFileSync("git", ["-c", "user.name=Agent", "-c", "user.email=agent@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-qm", ${JSON.stringify(message)}]); }`;
    const lintRuns = () => path.join(fake.dir, "lint-runs");
    const countingLint = () => [
      "node",
      "-e",
      `require("node:fs").appendFileSync(${JSON.stringify(lintRuns())}, "x")`,
    ];

    it("still runs the checks and reviews the committed change", async () => {
      const reviewPrompt = path.join(fake.dir, "review-prompt.md");
      installClaude(
        fake,
        `if (stdin.includes("# Self-Review")) fs.writeFileSync(${JSON.stringify(reviewPrompt)}, stdin);
else { ${edit} ${agentCommit("agent: fix greeting")} }
${succeed}`,
      );
      const api = makeApi();
      await run(api, {}, writeRegistry("", countingLint()));

      expect(api.fail).not.toHaveBeenCalled();
      expect(readFileSync(lintRuns(), "utf8")).toBe("x");
      const checks = api.sendEvent.mock.calls.find((c) => c[2] === "LOCAL_CHECKS_FINISHED");
      expect(checks?.[3]).toMatchObject({ ok: true });
      expect(checks?.[3].summary).not.toBe("Checks skipped");
      // The review saw the agent's commit, not an empty working tree.
      expect(readFileSync(reviewPrompt, "utf8")).toContain("+hello, world");
      expect(api.awaitApproval.mock.calls[0][2].metrics.claude.total_cost_usd).toBeCloseTo(0.04);
      expect(git(remote, "show", `${remoteBranches()[0]}:greeting.txt`)).toBe("hello, world");
    });

    it("re-runs the checks when the review commits its fix itself", async () => {
      installClaude(
        fake,
        `if (stdin.includes("# Self-Review")) { fs.writeFileSync("CHANGES.md", "- Fixed the greeting\\n"); ${agentCommit("review: add a changelog entry")} }
else { ${edit} ${agentCommit("agent: fix greeting")} }
${succeed}`,
      );
      const api = makeApi();
      await run(api, {}, writeRegistry("", countingLint()));

      expect(api.fail).not.toHaveBeenCalled();
      expect(readFileSync(lintRuns(), "utf8")).toBe("xx");
      const [branch] = remoteBranches();
      expect(git(remote, "show", `${branch}:greeting.txt`)).toBe("hello, world");
      expect(git(remote, "show", `${branch}:CHANGES.md`)).toBe("- Fixed the greeting");
      // The summary's file stats cover the whole branch, not just the review's commit.
      const summary: string = api.awaitApproval.mock.calls[0][2].result_summary;
      expect(summary).toContain("greeting.txt");
      expect(summary).toContain("CHANGES.md");
      expect(summary).toContain("2 files changed");
    });
  });

  it("finishes without a PR when the agent changes nothing", async () => {
    installClaude(fake, succeed);
    const api = makeApi();
    await run(api);

    expect(api.fail).not.toHaveBeenCalled();
    expect(api.complete.mock.calls[0][2].result_summary).toMatch(/no changes/);
    expect(remoteBranches()).toEqual([]);
    expect(ghCalls("pr", "create")).toEqual([]);
  });

  it("fails the job and pushes nothing when the agent fails", async () => {
    installClaude(fake, `${edit}\nprocess.stderr.write("boom");\nprocess.exit(1);`);
    const api = makeApi();
    await run(api);

    expect(api.fail.mock.calls[0][2].error.message).toMatch(/Claude Code failed/);
    expect(remoteBranches()).toEqual([]);
    expect(ghCalls("pr", "create")).toEqual([]);
  });

  it("stops before pushing when the job is canceled while the agent works", async () => {
    installClaude(fake, `${edit}\n${succeed}`);
    const api = makeApi();
    api.getJobStatus.mockResolvedValueOnce("RUNNING").mockResolvedValue("CANCELED");
    await run(api);

    expect(remoteBranches()).toEqual([]);
    expect(ghCalls("pr", "create")).toEqual([]);
    for (const report of [api.complete, api.awaitApproval, api.fail])
      expect(report).not.toHaveBeenCalled();
  });

  it("frees the worktree slot for the next job, whatever happened", async () => {
    installClaude(fake, "process.exit(1);");
    const registry = writeRegistry("    max_worktrees: 1\n");
    const first = makeApi();
    await run(first, {}, registry);
    expect(first.fail).toHaveBeenCalledOnce();

    installClaude(fake, `${edit}\n${succeed}`);
    const second = makeApi();
    await run(second, { task_id: "fedcba9876543210" }, registry);
    expect(second.requeue).not.toHaveBeenCalled();
    expect(second.awaitApproval).toHaveBeenCalledOnce();
  });

  it("names the known repos when it can't tell which one is meant", async () => {
    installClaude(fake, succeed);
    const api = makeApi();
    const registry = path.join(fake.dir, "two.yaml");
    writeFileSync(
      registry,
      "repos:\n  alpha:\n    clone: /nowhere/a\n  beta:\n    clone: /nowhere/b\n",
    );
    await run(api, { repo_hint: undefined, task_text: "do a thing" }, registry);
    expect(api.fail.mock.calls[0][2].error.message).toMatch(/alpha, beta/);
  });

  describe("CI", () => {
    const red: CICheckResult = {
      status: "completed",
      conclusion: "failure",
      summary: "lint failed",
    };
    const green: CICheckResult = { status: "completed", conclusion: "success" };
    const isFix = `stdin.includes("# CI Fix Required")`;
    const fixes = `if (${isFix}) fs.writeFileSync("greeting.txt", "hello!\\n"); else { ${edit} }`;

    function mockCi(results: CICheckResult[], failure = "Failed CI checks:\n- lint: fail") {
      // Run the waits between polls 50 times faster. Processes run in real time.
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      clock = setInterval(() => vi.advanceTimersByTime(500), 10);
      const pollChecks = vi.fn();
      for (const r of results) pollChecks.mockResolvedValueOnce(r);
      pollChecks.mockResolvedValue(results[results.length - 1]);
      ci = { name: "fake", pollChecks, getFailureSummary: vi.fn().mockResolvedValue(failure) };
    }
    const fixRuns = (api: ReturnType<typeof makeApi>) =>
      eventTypes(api).filter((t) => t === "CI_FIX_FINISHED").length;
    const summary = (api: ReturnType<typeof makeApi>) =>
      api.awaitApproval.mock.calls[0][2].result_summary as string;

    it("gives the failure to a fix run, pushes the fix, and reports no warning once green", async () => {
      mockCi([red, green]);
      const seen = path.join(fake.dir, "fix-prompt");
      installClaude(
        fake,
        `if (${isFix}) fs.writeFileSync(${JSON.stringify(seen)}, stdin);\n${fixes}\n${succeed}`,
      );
      const api = makeApi();
      await run(api, {}, undefined, 2);

      expect(fixRuns(api)).toBe(1);
      expect(readFileSync(seen, "utf-8")).toContain("- lint: fail");
      expect(git(remote, "show", `${remoteBranches()[0]}:greeting.txt`)).toBe("hello!");
      expect(summary(api)).not.toContain("⚠️");
    });

    it("stops at the attempt limit and says CI is still failing", async () => {
      mockCi([red]);
      const everyTime = `if (${isFix}) fs.appendFileSync("greeting.txt", "again\\n"); else { ${edit} }`;
      installClaude(fake, `${everyTime}\n${succeed}`);
      const api = makeApi();
      await run(api, {}, undefined, 2);

      expect(fixRuns(api)).toBe(2);
      expect(summary(api)).toContain("CI still failing after 2 fix attempt(s)");
    });

    it("doesn't spend a fix run when the job turned CI fixing off", async () => {
      mockCi([red]);
      installClaude(fake, `${fixes}\n${succeed}`);
      const api = makeApi();
      await run(api, { ci_fix_enabled: false }, undefined, 2);

      expect(fixRuns(api)).toBe(0);
      expect(summary(api)).toContain("automatic CI fixing is off");
    });

    it("doesn't spend a fix run when CI status can't be read", async () => {
      mockCi([{ status: "error", summary: "HTTP 502" }]);
      installClaude(fake, `${fixes}\n${succeed}`);
      const api = makeApi();
      await run(api, {}, undefined, 2);

      expect(fixRuns(api)).toBe(0);
      expect(summary(api)).toContain("HTTP 502");
    });
  });
});
