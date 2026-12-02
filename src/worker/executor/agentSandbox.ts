/**
 * How the worker contains the Claude Code agent it spawns.
 *
 * The agent works on code steered by chat messages, thread context and PR
 * comments from other people, so it runs with least privilege:
 *
 * - **Environment:** an allowlist. Claude Code gets what it needs to run and
 *   authenticate; Slack, Discord, Mongo, OpenAI, GitHub and internal tokens
 *   never reach it (or the commands it runs).
 * - **Permissions:** no `--dangerously-skip-permissions`. Writing runs use
 *   `acceptEdits` plus Claude Code's OS-level Bash sandbox (writes confined to
 *   the worktree, network limited to package registries, sensitive paths
 *   unreadable). Read-only runs use `dontAsk` with an explicit tool list.
 * - **Configuration:** only the operator's own user settings are loaded, never
 *   project/local settings or `.mcp.json` from the checked-out branch, which a
 *   PR author controls (hooks and MCP servers there would run on the host).
 *
 * Operators running workers inside a disposable VM can opt back into the old
 * behavior with SOS_AGENT_PERMISSIONS=bypass. The agent runs as the worker's
 * user, so it can then read the worker's own tokens.
 */

/** Variables Claude Code (and ordinary dev tools) need to run. */
const BASE_ENV = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
];

/** Claude Code authentication and model-provider settings (Anthropic, Bedrock, Vertex). */
const CLAUDE_ENV_PREFIXES = ["ANTHROPIC_", "CLAUDE_CODE_", "CLAUDE_CONFIG_DIR"];
const PROVIDER_ENV = [
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "AWS_PROFILE",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "CLOUD_ML_REGION",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
];

/** Server/worker secrets that must never be passed through, even if listed. */
const NEVER_PASS = /^(SLACK_|DISCORD_|MONGO_|SOS_|OPENAI_|GH_TOKEN$|GITHUB_TOKEN$|LINEAR_|SENTRY_)/;

/** Hosts sandboxed Bash may reach by default: package registries and GitHub (read-only use). */
export const DEFAULT_ALLOWED_DOMAINS = [
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "pypi.org",
  "files.pythonhosted.org",
  "proxy.golang.org",
  "sum.golang.org",
  "crates.io",
  "index.crates.io",
  "static.crates.io",
  "rubygems.org",
  "repo.maven.apache.org",
  "repo1.maven.org",
  "github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
  "raw.githubusercontent.com",
];

/** Package-manager caches that installs and test runs write to outside the worktree. */
const DEFAULT_ALLOW_WRITE = [
  "~/.npm",
  "~/.cache",
  "~/.yarn",
  "~/.pnpm-store",
  "~/Library/Caches",
  "~/.cargo/registry",
  "~/.cargo/git",
  "~/go/pkg/mod",
  "~/.gradle/caches",
  "~/.m2/repository",
];

/** Host credentials the agent has no reason to read. */
const DENY_READ = [
  "~/.ssh",
  "~/.aws",
  "~/.gnupg",
  "~/.config/gh",
  "~/.config/gcloud",
  "~/.azure",
  "~/.kube",
  "~/.docker/config.json",
  "~/.netrc",
  "~/.git-credentials",
  "~/.npmrc",
  "~/.pypirc",
];

/** Read-only tools for runs that only inspect code. */
const READ_ONLY_TOOLS = ["Read", "Grep", "Glob", "LS"];

export type AgentPermissions = "sandbox" | "bypass";
export type AgentProfile = "write" | "read";

function csv(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function agentPermissions(env: NodeJS.ProcessEnv = process.env): AgentPermissions {
  return env.SOS_AGENT_PERMISSIONS === "bypass" ? "bypass" : "sandbox";
}

/**
 * The environment for the Claude Code child process: the base allowlist,
 * Claude/provider auth, and any names in SOS_AGENT_ENV_PASSTHROUGH (except
 * known server secrets, which are always dropped).
 */
export function buildAgentEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  const extra = csv(env.SOS_AGENT_ENV_PASSTHROUGH);
  for (const [name, value] of Object.entries(env)) {
    if (value == null) continue;
    const wanted =
      BASE_ENV.includes(name) ||
      PROVIDER_ENV.includes(name) ||
      CLAUDE_ENV_PREFIXES.some((p) => name.startsWith(p)) ||
      extra.includes(name);
    if (wanted && !NEVER_PASS.test(name)) out[name] = value;
  }
  return out;
}

/**
 * The environment for lint and test commands the worker runs itself. The agent
 * may have edited what they execute, and they run outside its sandbox, so they
 * get the base allowlist and SOS_AGENT_ENV_PASSTHROUGH, and no credentials.
 */
export function buildCheckEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const extra = csv(env.SOS_AGENT_ENV_PASSTHROUGH);
  return Object.fromEntries(
    Object.entries(env).filter(
      ([name, value]) =>
        value != null &&
        (BASE_ENV.includes(name) || extra.includes(name)) &&
        !NEVER_PASS.test(name),
    ),
  );
}

/** A path as a permission-rule specifier: absolute paths take a `//` prefix. */
function rulePath(p: string): string {
  return p.startsWith("/") ? `/${p}` : p;
}

/** Claude Code settings JSON passed with `--settings`. */
export function buildAgentSettings(
  profile: AgentProfile,
  extraDenyRead: readonly string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  const denyRead = [...DENY_READ, ...extraDenyRead];
  return {
    sandbox: {
      enabled: true,
      // Writing runs: sandboxed Bash runs without a prompt. Read-only runs get no Bash.
      autoAllowBashIfSandboxed: profile === "write",
      allowUnsandboxedCommands: false,
      failIfUnavailable: true,
      network: {
        allowedDomains: [...DEFAULT_ALLOWED_DOMAINS, ...csv(env.SOS_AGENT_ALLOWED_DOMAINS)],
      },
      filesystem: {
        allowWrite: [...DEFAULT_ALLOW_WRITE, ...csv(env.SOS_AGENT_ALLOW_WRITE)],
        denyRead,
      },
    },
    permissions: {
      // The file tools are governed by permission rules, not the Bash sandbox.
      deny: denyRead.flatMap((p) => [`Read(${rulePath(p)})`, `Read(${rulePath(p)}/**)`]),
    },
  };
}

/**
 * CLI flags that replace `--dangerously-skip-permissions`.
 *
 * @param profile "write" for runs that edit code, "read" for review/plan runs.
 * @param mcpConfigArgs `--mcp-config <file>` (or empty).
 * @param mcpAllowedTools MCP tool names to allow (`mcp__server__tool`).
 * @param extraReadTools Additional tools for read-only runs (e.g. `Bash(git log *)`).
 */
export function buildAgentArgs(opts: {
  profile: AgentProfile;
  mcpConfigArgs?: string[];
  mcpAllowedTools?: string[];
  extraReadTools?: string[];
  extraDenyRead?: string[];
  env?: NodeJS.ProcessEnv;
}): string[] {
  const env = opts.env ?? process.env;
  // Never load .mcp.json from the checked-out branch, in either mode.
  const mcp = ["--strict-mcp-config", ...(opts.mcpConfigArgs ?? [])];
  const mcpTools = opts.mcpAllowedTools ?? [];

  if (agentPermissions(env) === "bypass") {
    return [
      "--dangerously-skip-permissions",
      ...mcp,
      ...(mcpTools.length > 0 ? ["--allowedTools", mcpTools.join(",")] : []),
    ];
  }

  const allowed =
    opts.profile === "read"
      ? [...READ_ONLY_TOOLS, ...(opts.extraReadTools ?? []), ...mcpTools]
      : mcpTools;

  return [
    "--permission-mode",
    opts.profile === "read" ? "dontAsk" : "acceptEdits",
    // Project/local settings come from the checked-out branch: ignore them.
    "--setting-sources",
    "user",
    "--settings",
    JSON.stringify(buildAgentSettings(opts.profile, opts.extraDenyRead, env)),
    ...mcp,
    ...(allowed.length > 0 ? ["--allowedTools", allowed.join(",")] : []),
  ];
}
