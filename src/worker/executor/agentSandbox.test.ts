import { describe, expect, it } from "vitest";
import {
  buildAgentArgs,
  buildAgentEnv,
  buildAgentSettings,
  buildCheckEnv,
} from "./agentSandbox.js";

const HOST_ENV: NodeJS.ProcessEnv = {
  PATH: "/usr/bin",
  HOME: "/home/me",
  LANG: "en_US.UTF-8",
  ANTHROPIC_API_KEY: "sk-ant-xxx",
  CLAUDE_CODE_OAUTH_TOKEN: "oauth",
  AWS_REGION: "us-east-1",
  SLACK_BOT_TOKEN: "xoxb-1",
  SLACK_APP_TOKEN: "xapp-1",
  DISCORD_BOT_TOKEN: "d",
  MONGO_URI: "mongodb://u:p@h",
  MONGO_PASSWORD: "p",
  SOS_INTERNAL_API_TOKEN: "internal",
  SOS_GITHUB_TOKEN: "ghp_x",
  OPENAI_API_KEY: "sk-openai",
  GH_TOKEN: "gh",
  GITHUB_TOKEN: "gh2",
  LINEAR_API_KEY: "lin",
  NPM_TOKEN: "npm",
  RANDOM_THING: "x",
};

function args(profile: "write" | "read", env: NodeJS.ProcessEnv = {}) {
  return buildAgentArgs({
    profile,
    mcpConfigArgs: ["--mcp-config", "/w/.sonofsteve/mcp-config.json"],
    mcpAllowedTools: ["mcp__linear__search"],
    extraDenyRead: ["/w/.sonofsteve/mcp-config.json"],
    env,
  });
}

function settingsOf(a: string[]) {
  return JSON.parse(a[a.indexOf("--settings") + 1]);
}

describe("buildAgentEnv", () => {
  it("passes only what Claude Code needs and drops every server secret", () => {
    const env = buildAgentEnv(HOST_ENV);
    expect(Object.keys(env).sort()).toEqual(
      ["ANTHROPIC_API_KEY", "AWS_REGION", "CLAUDE_CODE_OAUTH_TOKEN", "HOME", "LANG", "PATH"].sort(),
    );
  });

  it("honors SOS_AGENT_ENV_PASSTHROUGH but never for server secrets", () => {
    const env = buildAgentEnv({
      ...HOST_ENV,
      SOS_AGENT_ENV_PASSTHROUGH:
        "NPM_TOKEN, SLACK_BOT_TOKEN,MONGO_URI,GH_TOKEN,SOS_INTERNAL_API_TOKEN",
    });
    expect(env.NPM_TOKEN).toBe("npm");
    expect(env.SLACK_BOT_TOKEN).toBeUndefined();
    expect(env.MONGO_URI).toBeUndefined();
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.SOS_INTERNAL_API_TOKEN).toBeUndefined();
  });
});

describe("buildCheckEnv", () => {
  it("has no credentials, not even Claude's", () => {
    expect(Object.keys(buildCheckEnv(HOST_ENV)).sort()).toEqual(["HOME", "LANG", "PATH"]);
  });

  it("honors SOS_AGENT_ENV_PASSTHROUGH but never for server secrets", () => {
    const env = buildCheckEnv({ ...HOST_ENV, SOS_AGENT_ENV_PASSTHROUGH: "NPM_TOKEN,GH_TOKEN" });
    expect(Object.keys(env).sort()).toEqual(["HOME", "LANG", "NPM_TOKEN", "PATH"]);
  });
});

describe("buildAgentArgs", () => {
  it("write profile: acceptEdits + sandbox, no permission bypass, no project settings", () => {
    const a = args("write");
    expect(a).not.toContain("--dangerously-skip-permissions");
    expect(a.slice(0, 2)).toEqual(["--permission-mode", "acceptEdits"]);
    expect(a[a.indexOf("--setting-sources") + 1]).toBe("user");
    expect(a).toContain("--strict-mcp-config");
    expect(a[a.indexOf("--mcp-config") + 1]).toBe("/w/.sonofsteve/mcp-config.json");
    expect(a[a.indexOf("--allowedTools") + 1]).toBe("mcp__linear__search");

    const s = settingsOf(a);
    expect(s.sandbox).toMatchObject({
      enabled: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      failIfUnavailable: true,
    });
    expect(s.sandbox.network.allowedDomains).toContain("registry.npmjs.org");
    expect(s.sandbox.filesystem.denyRead).toEqual(
      expect.arrayContaining(["~/.ssh", "~/.config/gh", "/w/.sonofsteve/mcp-config.json"]),
    );
    // Absolute paths in permission rules take a // prefix.
    expect(s.permissions.deny).toEqual(
      expect.arrayContaining([
        "Read(~/.ssh)",
        "Read(~/.ssh/**)",
        "Read(//w/.sonofsteve/mcp-config.json)",
      ]),
    );
  });

  it("read profile: dontAsk with read-only tools and no auto-allowed Bash", () => {
    const a = args("read");
    expect(a.slice(0, 2)).toEqual(["--permission-mode", "dontAsk"]);
    expect(a[a.indexOf("--allowedTools") + 1]).toBe("Read,Grep,Glob,LS,mcp__linear__search");
    expect(settingsOf(a).sandbox.autoAllowBashIfSandboxed).toBe(false);
  });

  it("extends domains and writable paths from env", () => {
    const s = settingsOf(
      args("write", {
        SOS_AGENT_ALLOWED_DOMAINS: "npm.example.com, git.example.com",
        SOS_AGENT_ALLOW_WRITE: "~/.bun",
      }),
    );
    expect(s.sandbox.network.allowedDomains).toEqual(
      expect.arrayContaining(["npm.example.com", "git.example.com"]),
    );
    expect(s.sandbox.filesystem.allowWrite).toContain("~/.bun");
  });

  it("SOS_AGENT_PERMISSIONS=bypass restores the old flag but still skips repo MCP config", () => {
    const a = args("write", { SOS_AGENT_PERMISSIONS: "bypass" });
    expect(a).toEqual([
      "--dangerously-skip-permissions",
      "--strict-mcp-config",
      "--mcp-config",
      "/w/.sonofsteve/mcp-config.json",
      "--allowedTools",
      "mcp__linear__search",
    ]);
  });

  it("settings are valid JSON with only known top-level keys", () => {
    expect(Object.keys(buildAgentSettings("write")).sort()).toEqual(["permissions", "sandbox"]);
  });
});
