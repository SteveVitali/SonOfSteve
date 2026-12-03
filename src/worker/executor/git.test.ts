import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitAll, getBranchDiff, hasChanges, hasNewCommits, push } from "./git.js";

/** A real git repo in a temp dir whose path contains a space. */
describe("git helpers (real git)", () => {
  let dir: string;

  beforeEach(() => {
    dir = path.join(mkdtempSync(path.join(tmpdir(), "sos git ")), "repo dir");
    execFileSync("git", ["init", "-q", "-b", "main", dir]);
    execFileSync("git", ["-C", dir, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", dir, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", dir, "config", "commit.gpgsign", "false"]);
  });

  afterEach(() => rmSync(path.dirname(dir), { recursive: true, force: true }));

  it("handles paths with spaces and commit messages with shell syntax", () => {
    writeFileSync(path.join(dir, "a.txt"), "hello\n");
    expect(hasChanges(dir)).toBe(true);

    const canary = path.join(dir, "PWNED");
    const message = `fix: \`touch ${canary}\` $(touch ${canary})`;
    const sha = commitAll(dir, message);

    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(existsSync(canary)).toBe(false);
    expect(
      execFileSync("git", ["-C", dir, "log", "-1", "--format=%s"], { encoding: "utf-8" }).trim(),
    ).toBe(message);
    expect(hasChanges(dir)).toBe(false);
  });

  it("diffs the agent's commits and uncommitted work against the base branch", () => {
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", dir, ...args], { encoding: "utf-8" });
    const remote = path.join(path.dirname(dir), "remote.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    writeFileSync(path.join(dir, "base.txt"), "base\n");
    commitAll(dir, "base");
    git("remote", "add", "origin", remote);
    git("push", "-q", "origin", "main");
    git("fetch", "-q", "origin");

    writeFileSync(path.join(dir, "committed.txt"), "committed\n");
    commitAll(dir, "agent commit");
    writeFileSync(path.join(dir, "new.txt"), "uncommitted\n");

    const diff = getBranchDiff(dir, "main");
    expect(diff).toContain("+committed");
    expect(diff).toContain("+uncommitted");
    expect(diff).not.toContain("+base");
    expect(getBranchDiff(dir, "$(id)")).toBe("");
  });

  it("refuses unsafe branch names before running git", () => {
    expect(() => push(dir, "--receive-pack=evil")).toThrow(/unsupported branch name/);
    expect(() => push(dir, "x;id")).toThrow(/unsupported branch name/);
    expect(hasNewCommits(dir, "$(id)")).toBe(false);
  });
});
