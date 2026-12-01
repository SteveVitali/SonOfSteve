import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitAll, getDiff, hasChanges, hasNewCommits, push } from "./git.js";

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
    expect(getDiff(dir)).toContain("+hello");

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

  it("refuses unsafe branch names before running git", () => {
    expect(() => push(dir, "--receive-pack=evil")).toThrow(/unsupported branch name/);
    expect(() => push(dir, "x;id")).toThrow(/unsupported branch name/);
    expect(hasNewCommits(dir, "$(id)")).toBe(false);
  });
});
