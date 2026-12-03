import { existsSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FakeCli, installFakeCli } from "./fakeCli.testutil.js";
import { createPr, detectExistingPr, promotePr, prTitle } from "./pr.js";
import type { RepoEntry } from "./repoRegistry.js";

const PR_URL = "https://github.com/octo-org/octo-repo/pull/7";

function repo(overrides: Partial<RepoEntry> = {}): RepoEntry {
  return {
    id: "octo-repo",
    clone: "git@github.com:octo-org/octo-repo.git",
    default_branch: "main",
    max_worktrees: 1,
    clean_mode: "light",
    ...overrides,
  };
}

describe("createPr (real child processes, fake gh on PATH)", () => {
  let fake: FakeCli;

  beforeEach(() => {
    fake = installFakeCli({ gh: { "pr create": PR_URL, "pr view": PR_URL } });
  });

  afterEach(() => fake.restore());

  it("passes hostile task text to gh as one literal argument, never through a shell", () => {
    const canary = path.join(fake.dir, "PWNED");
    const taskText = `fix \`id\` $(touch ${canary}) ; touch ${canary} && echo "quoted"`;

    const result = createPr(
      fake.dir,
      repo(),
      "sos/task-1",
      "task-1",
      taskText,
      "",
      undefined,
      [],
      true,
    );

    expect(result).toEqual({ url: PR_URL, draft: true });
    expect(existsSync(canary)).toBe(false);

    const [create] = fake.calls();
    expect(create.argv.slice(0, 3)).toEqual(["gh", "pr", "create"]);
    const title = create.argv[create.argv.indexOf("--title") + 1];
    expect(title).toBe(prTitle(taskText));
    // The body goes over stdin, not a predictable /tmp file.
    expect(create.argv[create.argv.indexOf("--body-file") + 1]).toBe("-");
    expect(create.stdin).toContain(taskText);
    expect(create.argv).toContain("--draft");
    expect(create.cwd).toBe(fake.dir);
  });

  it("adds only valid reviewers on non-draft PRs", () => {
    createPr(
      fake.dir,
      repo({ pr: { reviewers_default: ["octocat", "octo-org/reviewers"] } }),
      "sos/task-2",
      "task-2",
      "add a feature",
      "",
      undefined,
      ["@alice", "$(id)", "-x", "alice", "bad;name"],
      false,
    );

    const edit = fake.calls().find((c) => c.argv[2] === "edit");
    expect(edit?.argv).toEqual([
      "gh",
      "pr",
      "edit",
      PR_URL,
      "--add-reviewer",
      "alice,octocat,octo-org/reviewers",
    ]);
  });

  it("refuses branch names that could be read as options or shell syntax", () => {
    expect(() =>
      createPr(fake.dir, repo(), "--upload-pack=evil", "t", "task", "", undefined, [], true),
    ).toThrow(/unsupported branch name/);
    expect(() =>
      createPr(fake.dir, repo({ default_branch: "main;id" }), "sos/x", "t", "task", ""),
    ).toThrow(/unsupported base branch name/);
    expect(fake.calls()).toHaveLength(0);
  });

  it("detectExistingPr returns null for an unsafe branch without calling gh", () => {
    expect(detectExistingPr(fake.dir, "$(id)")).toBeNull();
    expect(fake.calls()).toHaveLength(0);
    expect(detectExistingPr(fake.dir, "sos/task-1")).toBe(PR_URL);
  });

  it("promotePr accepts reviewers as a string and rejects non-PR URLs", () => {
    promotePr(PR_URL, "alice, $(id) bob" as unknown as string[]);
    const edit = fake.calls().find((c) => c.argv[2] === "edit");
    expect(edit?.argv.at(-1)).toBe("alice,bob");

    expect(() => promotePr("--repo=evil/x")).toThrow(/Cannot parse GitHub PR URL/);
  });
});

describe("prTitle", () => {
  it("prefers the job's title and otherwise cuts the task at a word", () => {
    expect(prTitle("anything", "  Add a farewell helper ")).toBe("sos: Add a farewell helper");
    const task =
      'In sos-demo, add a farewell(name) function in src/greet.js that returns "Goodbye, <name>!", with a test.';
    expect(prTitle(task)).toBe(
      "sos: In sos-demo, add a farewell(name) function in src/greet.js that…",
    );
    expect(prTitle("Fix the bug\nDetails follow here")).toBe("sos: Fix the bug");
    expect(prTitle("x".repeat(100)).length).toBeLessThanOrEqual(5 + 72);
  });
});
