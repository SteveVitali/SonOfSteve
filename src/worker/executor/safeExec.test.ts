import { describe, expect, it } from "vitest";
import {
  assertSafeRef,
  isSafeRefName,
  isValidReviewer,
  parseGitHubPrUrl,
  partitionReviewers,
  run,
  runAsync,
} from "./safeExec.js";

describe("isSafeRefName", () => {
  it.each([
    "main",
    "sos/task-123",
    "feature/x.y",
    "release-1.2",
    "user+fix",
    "worktree/my-repo-n-1-base",
  ])("accepts %s", (name) => {
    expect(isSafeRefName(name)).toBe(true);
  });

  it.each([
    "",
    "-x",
    "--upload-pack=evil",
    "a..b",
    "a//b",
    "/a",
    "a/",
    "a.",
    "a.lock",
    "x/.hidden",
    "x/y.lock/z",
    "$(id)",
    "`id`",
    "a b",
    "a;b",
    "a|b",
    "a@{1}",
    "é",
    "a".repeat(201),
  ])("rejects %j", (name) => {
    expect(isSafeRefName(name)).toBe(false);
  });

  it("assertSafeRef names what it rejected", () => {
    expect(() => assertSafeRef("-x", "PR head branch")).toThrow(
      'Refusing unsupported PR head branch name: "-x"',
    );
    expect(assertSafeRef("main")).toBe("main");
  });
});

describe("reviewers", () => {
  it("validates GitHub logins and org/team reviewers", () => {
    expect(isValidReviewer("octocat")).toBe(true);
    expect(isValidReviewer("a-b-c")).toBe(true);
    expect(isValidReviewer("octo-org/team.name_1")).toBe(true);
    expect(isValidReviewer("-x")).toBe(false);
    expect(isValidReviewer("a--b")).toBe(false);
    expect(isValidReviewer("ab-")).toBe(false);
    expect(isValidReviewer("a".repeat(40))).toBe(false);
    expect(isValidReviewer("a/b/c")).toBe(false);
    expect(isValidReviewer("$(id)")).toBe(false);
  });

  it("partitions, strips @, dedupes, and accepts strings", () => {
    expect(partitionReviewers(["@alice", "alice", "$(id)", " bob ", ""])).toEqual({
      valid: ["alice", "bob"],
      rejected: ["$(id)"],
    });
    expect(partitionReviewers("alice, bob carol").valid).toEqual(["alice", "bob", "carol"]);
    expect(partitionReviewers([42, "alice"])).toEqual({ valid: ["alice"], rejected: ["42"] });
    expect(partitionReviewers(undefined)).toEqual({ valid: [], rejected: [] });
  });
});

describe("parseGitHubPrUrl", () => {
  it("parses github.com PR URLs", () => {
    expect(parseGitHubPrUrl("https://github.com/octo-org/octo-repo/pull/12")).toEqual({
      owner: "octo-org",
      repo: "octo-repo",
      number: 12,
    });
    expect(parseGitHubPrUrl("https://github.com/o/r.js/pull/3/files").repo).toBe("r.js");
  });

  it.each([
    'https://github.com/o/r"; id; "/pull/1',
    "https://example.com/o/r/pull/1",
    "--repo=x/pull/1",
    "https://github.com/o/r/issues/1",
  ])("rejects %s", (url) => {
    expect(() => parseGitHubPrUrl(url)).toThrow(/Cannot parse GitHub PR URL/);
  });
});

describe("run", () => {
  it("executes without a shell: metacharacters arrive literally", () => {
    const out = run(process.execPath, [
      "-e",
      "process.stdout.write(process.argv[1])",
      "$(id); `id` | x",
    ]);
    expect(out).toBe("$(id); `id` | x");
  });

  it("feeds input on stdin", () => {
    const out = run(
      process.execPath,
      ["-e", "process.stdout.write(require('fs').readFileSync(0,'utf8'))"],
      {
        input: "hello $(id)",
      },
    );
    expect(out).toBe("hello $(id)");
  });
});

describe("runAsync", () => {
  it("runs without a shell and resolves stdout", async () => {
    const { stdout } = await runAsync(process.execPath, [
      "-e",
      "process.stdout.write(process.argv[1])",
      "$(id)",
    ]);
    expect(stdout).toBe("$(id)");
  });

  it("rejects on non-zero exit with output attached", async () => {
    await expect(
      runAsync(process.execPath, ["-e", "process.stdout.write('boom'); process.exit(3)"]),
    ).rejects.toMatchObject({ stdout: "boom" });
  });

  it("doesn't block the event loop while the child runs", async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    await runAsync(process.execPath, ["-e", "setTimeout(() => {}, 150)"]);
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(3);
  });
});
