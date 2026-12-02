/**
 * Setup checks behind `npm run doctor`. Each returns a result and never throws;
 * the worker runs the local ones at startup too.
 */
import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import { MongoClient } from "mongodb";
import { parse as parseYaml } from "yaml";
import { getCapabilities } from "../shared/capabilities.js";

export type CheckStatus = "ok" | "warn" | "fail";

export interface CheckResult {
  name: string;
  status: CheckStatus;
  detail: string;
}

const ok = (name: string, detail: string): CheckResult => ({ name, status: "ok", detail });
const warn = (name: string, detail: string): CheckResult => ({ name, status: "warn", detail });
const fail = (name: string, detail: string): CheckResult => ({ name, status: "fail", detail });

type Env = NodeJS.ProcessEnv;
/** Run a command and return its output; throws if it is missing or fails. */
export type Exec = (file: string, args: string[]) => string;

const exec: Exec = (file, args) =>
  execFileSync(file, args, {
    encoding: "utf-8",
    timeout: 15_000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

/** What kind of request failure; never its message, which can quote a URL or header. */
function requestError(err: unknown): string {
  const e = err as { status?: number; cause?: { code?: string }; constructor?: { name?: string } };
  return e?.status ? `HTTP ${e.status}` : (e?.cause?.code ?? e?.constructor?.name ?? "error");
}

/** First line of an error from a local command or file. */
function firstLine(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split("\n")[0].slice(0, 200);
}

export function checkNode(version = process.versions.node): CheckResult {
  const major = Number.parseInt(version, 10);
  return major >= 22
    ? ok("Node.js", `v${version}`)
    : fail("Node.js", `v${version} found; version 22 or newer is required`);
}

/** Placeholder values from .env.example count as unset. */
export function checkRequiredEnv(env: Env = process.env): CheckResult[] {
  const results: CheckResult[] = [];
  const token = env.SOS_INTERNAL_API_TOKEN;
  if (!token) results.push(fail("SOS_INTERNAL_API_TOKEN", "not set"));
  else if (token.startsWith("change-me"))
    results.push(
      fail("SOS_INTERNAL_API_TOKEN", "still the example value; run: openssl rand -hex 32"),
    );
  else if (token.length < 16)
    results.push(warn("SOS_INTERNAL_API_TOKEN", "short; run: openssl rand -hex 32"));
  else results.push(ok("SOS_INTERNAL_API_TOKEN", "set"));

  for (const name of ["SOS_WORKSPACE_ROOT", "SOS_REPO_REGISTRY"]) {
    const value = env[name];
    if (!value) results.push(fail(name, "not set"));
    else if (value.startsWith("/Users/you/"))
      results.push(fail(name, `still the example value (${value})`));
    else results.push(ok(name, value));
  }
  return results;
}

export function checkClaudeCli(run: Exec = exec): CheckResult {
  try {
    return ok("Claude Code CLI", run("claude", ["--version"]));
  } catch (err: unknown) {
    return fail(
      "Claude Code CLI",
      (err as NodeJS.ErrnoException).code === "ENOENT"
        ? "`claude` not found on PATH; install it from https://code.claude.com"
        : firstLine(err),
    );
  }
}

export function checkGitHubCli(run: Exec = exec): CheckResult {
  try {
    run("gh", ["--version"]);
  } catch {
    return fail("GitHub CLI", "`gh` not found on PATH; install it from https://cli.github.com");
  }
  try {
    run("gh", ["auth", "status"]);
    return ok("GitHub CLI", "signed in");
  } catch {
    return fail("GitHub CLI", "not signed in; run: gh auth login");
  }
}

/** The agent sandbox uses bubblewrap and socat on Linux; macOS has it built in. */
export function checkSandbox(
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
  run: Exec = exec,
): CheckResult {
  if (env.SOS_AGENT_PERMISSIONS === "bypass")
    return warn("Agent sandbox", "off (SOS_AGENT_PERMISSIONS=bypass); only for disposable VMs");
  if (platform === "darwin") return ok("Agent sandbox", "built in on macOS");
  if (platform !== "linux") return warn("Agent sandbox", `not tested on ${platform}`);
  const missing = ["bwrap", "socat"].filter((bin) => {
    try {
      run("which", [bin]);
      return false;
    } catch {
      return true;
    }
  });
  return missing.length === 0
    ? ok("Agent sandbox", "bubblewrap and socat found")
    : fail("Agent sandbox", `missing ${missing.join(", ")}; install bubblewrap and socat`);
}

export function checkWorkspace(env: Env = process.env): CheckResult {
  const dir = env.SOS_WORKSPACE_ROOT;
  if (!dir) return fail("Workspace", "SOS_WORKSPACE_ROOT is not set");
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    if (!statSync(dir).isDirectory()) return fail("Workspace", `${dir} is not a directory`);
    accessSync(dir, constants.W_OK);
    return ok("Workspace", `${dir} is writable`);
  } catch (err: unknown) {
    return fail("Workspace", firstLine(err));
  }
}

export function checkRegistry(env: Env = process.env): CheckResult {
  const file = env.SOS_REPO_REGISTRY;
  if (!file) return fail("Repo registry", "SOS_REPO_REGISTRY is not set");
  if (!existsSync(file))
    return fail("Repo registry", `${file} not found; copy repo-registry.example.yaml`);
  try {
    // Parsed here, not with loadRegistry: that logs errors and returns an empty
    // registry, and reads a list as repos named "0", "1", …
    const repos: unknown = parseYaml(readFileSync(file, "utf-8"))?.repos;
    if (Array.isArray(repos))
      return fail("Repo registry", "`repos` must be a map of name to settings, not a list");
    const entries = Object.entries((repos ?? {}) as Record<string, { clone?: unknown } | null>);
    if (entries.length === 0) return fail("Repo registry", `${file} lists no repos`);
    const noClone = entries.filter(([, e]) => typeof e?.clone !== "string").map(([id]) => id);
    if (noClone.length > 0)
      return fail("Repo registry", `no \`clone\` URL for: ${noClone.join(", ")}`);
    const example = entries.filter(([, e]) => String(e?.clone).includes("yourorg/"));
    if (example.length > 0)
      return warn("Repo registry", "still has the example repos; replace them with yours");
    return ok(
      "Repo registry",
      `${entries.length} repo(s): ${entries.map(([id]) => id).join(", ")}`,
    );
  } catch (err: unknown) {
    return fail("Repo registry", firstLine(err));
  }
}

export async function checkMongo(uri: string, timeoutMs = 4_000): Promise<CheckResult> {
  // Report the host only: the URI can hold a password, and one that isn't
  // URL-encoded can contain "@", "/" or "?", so cut at the last "@".
  const host = uri
    .replace(/^[a-z+]+:\/\//i, "")
    .replace(/^.*@/s, "")
    .split(/[/?]/)[0];
  let client: MongoClient | undefined;
  try {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: timeoutMs });
    await client.db("admin").command({ ping: 1 });
    return ok("MongoDB", `reachable at ${host}`);
  } catch {
    return fail(
      "MongoDB",
      `not reachable at ${host}; run \`docker compose up -d\`, or check MONGO_URI`,
    );
  } finally {
    await client?.close().catch(() => {});
  }
}

/** Validates the key and model with a free metadata request (no tokens used). */
export async function checkAnthropic(model: string, env: Env = process.env): Promise<CheckResult> {
  const name = "Anthropic API";
  const apiKey = env.SOS_LLM_API_KEY || env.ANTHROPIC_API_KEY;
  if (!apiKey || apiKey.endsWith("..."))
    return fail(name, "ANTHROPIC_API_KEY is not set; chat won't get replies");
  try {
    await new Anthropic({ apiKey, timeout: 10_000, maxRetries: 0 }).models.retrieve(model);
    return ok(name, `key works, ${model} is available`);
  } catch (err: unknown) {
    if (err instanceof Anthropic.AuthenticationError) return fail(name, "the key was rejected");
    if (err instanceof Anthropic.NotFoundError) return fail(name, `unknown model "${model}"`);
    return warn(name, `couldn't check the key (${requestError(err)})`);
  }
}

/** OpenAI-compatible gateways: list models, which is free and needs a valid key. */
export async function checkGateway(
  env: Env = process.env,
  fetchFn: typeof fetch = fetch,
): Promise<CheckResult> {
  const name = "LLM gateway";
  const baseUrl = env.SOS_LLM_BASE_URL;
  if (!baseUrl) return fail(name, "SOS_LLM_BASE_URL is not set");
  try {
    const res = await fetchFn(`${baseUrl.replace(/\/+$/, "")}/models`, {
      headers: { Authorization: `Bearer ${env.SOS_LLM_API_KEY ?? ""}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return ok(name, "reachable, key accepted");
    if (res.status === 401 || res.status === 403) return fail(name, "the key was rejected");
    return warn(name, `answered HTTP ${res.status} to a model list request`);
  } catch (err: unknown) {
    return fail(name, `not reachable (${requestError(err)})`);
  }
}

/** Chat platforms and optional modules: informational, never failures. */
export function checkOptional(env: Env = process.env): CheckResult[] {
  const results: CheckResult[] = [];
  const slack = [env.SLACK_APP_TOKEN, env.SLACK_BOT_TOKEN].filter(Boolean).length;
  if (slack === 1)
    results.push(warn("Slack", "set both SLACK_APP_TOKEN and SLACK_BOT_TOKEN, or neither"));
  else results.push(ok("Slack", slack === 2 ? "configured" : "off"));
  results.push(ok("Discord", env.DISCORD_BOT_TOKEN ? "configured" : "off"));
  for (const [name, c] of Object.entries(getCapabilities(env)))
    results.push(ok(name, c.enabled ? "on (experimental)" : `off. ${c.reason}`));
  return results;
}

/** What a worker needs on its own machine. */
export function localWorkerChecks(env: Env = process.env): CheckResult[] {
  return [
    checkNode(),
    checkClaudeCli(),
    checkGitHubCli(),
    checkSandbox(env),
    checkWorkspace(env),
    checkRegistry(env),
  ];
}
