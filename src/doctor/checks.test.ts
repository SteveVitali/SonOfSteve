import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkAnthropic,
  checkClaudeCli,
  checkGateway,
  checkGitHubCli,
  checkMongo,
  checkNode,
  checkOptional,
  checkRegistry,
  checkRequiredEnv,
  checkSandbox,
  checkWorkspace,
  type Exec,
} from "./checks.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "sos-doctor-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const statuses = (rs: Array<{ name: string; status: string }>) =>
  Object.fromEntries(rs.map((r) => [r.name, r.status]));

describe("environment", () => {
  it("requires Node 22", () => {
    expect(checkNode("22.1.0").status).toBe("ok");
    expect(checkNode("20.9.0").status).toBe("fail");
  });

  it("treats .env.example placeholders as unset", () => {
    expect(
      statuses(
        checkRequiredEnv({
          SOS_INTERNAL_API_TOKEN: "change-me-to-a-random-secret",
          SOS_WORKSPACE_ROOT: "/Users/you/sonofsteve-work",
        }),
      ),
    ).toEqual({
      SOS_INTERNAL_API_TOKEN: "fail",
      SOS_WORKSPACE_ROOT: "fail",
      SOS_REPO_REGISTRY: "fail",
    });
  });

  it("never prints the token", () => {
    const results = checkRequiredEnv({ SOS_INTERNAL_API_TOKEN: "s3cret-s3cret-s3cret" });
    expect(JSON.stringify(results)).not.toContain("s3cret");
  });
});

describe("tools", () => {
  const missing: Exec = () => {
    throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
  };

  it("explains a missing Claude Code or GitHub CLI", () => {
    expect(checkClaudeCli(missing).detail).toMatch(/not found on PATH/);
    expect(checkGitHubCli(missing).detail).toMatch(/not found on PATH/);
  });

  it("tells a signed-out gh from a missing one", () => {
    const signedOut: Exec = (_file, args) => {
      if (args[0] === "auth") throw new Error("not logged in");
      return "gh version 2";
    };
    expect(checkGitHubCli(signedOut).detail).toMatch(/gh auth login/);
    expect(checkGitHubCli(() => "ok").status).toBe("ok");
  });

  it("checks the Linux sandbox tools", () => {
    expect(checkSandbox({}, "linux", missing).status).toBe("fail");
    expect(checkSandbox({}, "linux", () => "/usr/bin/x").status).toBe("ok");
    expect(checkSandbox({}, "darwin", missing).status).toBe("ok");
    expect(checkSandbox({ SOS_AGENT_PERMISSIONS: "bypass" }, "linux", missing).status).toBe("warn");
  });
});

describe("files", () => {
  it("creates a missing workspace and rejects a file in its place", () => {
    expect(checkWorkspace({ SOS_WORKSPACE_ROOT: path.join(dir, "a/b") }).status).toBe("ok");
    const file = path.join(dir, "f");
    writeFileSync(file, "");
    expect(checkWorkspace({ SOS_WORKSPACE_ROOT: file }).status).toBe("fail");
  });

  it("parses the registry", () => {
    const file = path.join(dir, "r.yaml");
    expect(checkRegistry({ SOS_REPO_REGISTRY: file }).detail).toMatch(/not found/);
    const check = (yaml: string) => {
      writeFileSync(file, yaml);
      return checkRegistry({ SOS_REPO_REGISTRY: file });
    };
    expect(check("repos:\n  demo:\n    clone: git@github.com:o/demo.git\n")).toMatchObject({
      status: "ok",
      detail: "1 repo(s): demo",
    });
    expect(check("repos:\n  - id: demo\n").detail).toMatch(/not a list/);
    expect(check("repos:\n  demo: {}\n").detail).toMatch(/no `clone` URL for: demo/);
    expect(check("repos: {}\n").status).toBe("fail");
    expect(check("repos: [unclosed\n").status).toBe("fail");
    expect(check("repos:\n  a:\n    clone: git@github.com:yourorg/a.git\n").status).toBe("warn");
  });
});

describe("services", () => {
  it("reports an unreachable MongoDB without its credentials", async () => {
    const r = await checkMongo("mongodb://user:hunter2@127.0.0.1:1/?x=1", 300);
    expect(r.status).toBe("fail");
    expect(r.detail).toContain("127.0.0.1:1");
    expect(r.detail).not.toContain("hunter2");
  });

  it("hides credentials even when the password isn't URL-encoded", async () => {
    for (const password of ["hunter@secret", "hunter/secret", "hunter@sec/ret9", "hunter?secret"]) {
      const { detail } = await checkMongo(`mongodb://dbuser:${password}@db.example:1/x`, 300);
      expect(detail).toContain("db.example");
      for (const part of ["dbuser", ...password.split(/[@/?]/)]) expect(detail).not.toContain(part);
    }
  });

  it("doesn't repeat a request error that could quote a URL or key", async () => {
    const failing = (async () => {
      throw Object.assign(new TypeError("bad https://u:hunter2@gw.example and key sk-1"), {
        cause: { code: "ENOTFOUND" },
      });
    }) as typeof fetch;
    const env = { SOS_LLM_BASE_URL: "https://gw.example", SOS_LLM_API_KEY: "sk-1" };
    const { status, detail } = await checkGateway(env, failing);
    expect(status).toBe("fail");
    expect(detail).toBe("not reachable (ENOTFOUND)");
  });

  it("fails without an Anthropic key or with the example one", async () => {
    expect((await checkAnthropic("m", {})).status).toBe("fail");
    expect((await checkAnthropic("m", { ANTHROPIC_API_KEY: "sk-ant-..." })).status).toBe("fail");
  });

  it("maps gateway answers", async () => {
    const env = { SOS_LLM_BASE_URL: "https://gw.example/", SOS_LLM_API_KEY: "k" };
    const answer = (status: number) => (async () => new Response("{}", { status })) as typeof fetch;
    expect((await checkGateway(env, answer(200))).status).toBe("ok");
    expect((await checkGateway(env, answer(401))).status).toBe("fail");
    expect((await checkGateway(env, answer(404))).status).toBe("warn");
  });
});

describe("optional", () => {
  it("warns about half-configured Slack and lists modules without failing", () => {
    const results = checkOptional({ SLACK_BOT_TOKEN: "xoxb-x" });
    expect(statuses(results).Slack).toBe("warn");
    expect(results.every((r) => r.status !== "fail")).toBe(true);
    expect(results.find((r) => r.name === "knowledge")?.detail).toMatch(/^off/);
  });
});
