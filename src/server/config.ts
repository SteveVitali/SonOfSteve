import { createLogger } from "../shared/logger.js";

const log = createLogger("server:config");

function required(name: string): string {
  const val = process.env[name];
  if (!val) {
    log.error(`Missing required env var: ${name}`);
    process.exit(1);
  }
  return val;
}

function optional(name: string, fallback: string): string {
  return process.env[name] || fallback;
}

function optionalInt(name: string, fallback: number): number {
  const val = process.env[name];
  return val ? parseInt(val, 10) : fallback;
}

/** Default when nothing is configured: the MongoDB from `docker compose up -d`. */
export const DEFAULT_MONGO_URI = "mongodb://localhost:27017";

/**
 * Resolve the MongoDB connection string.
 * 1. `MONGO_URI` if set (any MongoDB URI, local or Atlas).
 * 2. Legacy Atlas form: `MONGO_HOST` + `MONGO_USERNAME` + `MONGO_PASSWORD` → `mongodb+srv://…`.
 * 3. Otherwise the local Docker Compose instance.
 */
export function resolveMongoUri(env: NodeJS.ProcessEnv = process.env): string {
  if (env.MONGO_URI) return env.MONGO_URI;
  if (env.MONGO_HOST) {
    const user = env.MONGO_USERNAME;
    const pass = env.MONGO_PASSWORD;
    if (!user || !pass) {
      log.error("MONGO_HOST is set but MONGO_USERNAME or MONGO_PASSWORD is missing");
      process.exit(1);
    }
    return `mongodb+srv://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${env.MONGO_HOST}`;
  }
  return DEFAULT_MONGO_URI;
}

/**
 * The routing LLM provider. Explicit SOS_LLM_PROVIDER wins; otherwise a base
 * URL means an OpenAI-compatible gateway, and anything else means Anthropic
 * directly (so setting just ANTHROPIC_API_KEY works).
 */
export function resolveLlmProvider(
  env: NodeJS.ProcessEnv = process.env,
): "anthropic" | "openai_compatible" {
  const explicit = env.SOS_LLM_PROVIDER;
  if (explicit === "anthropic" || explicit === "openai_compatible") return explicit;
  if (explicit) {
    log.error(`Unknown SOS_LLM_PROVIDER "${explicit}" (use "anthropic" or "openai_compatible")`);
    process.exit(1);
  }
  return env.SOS_LLM_BASE_URL ? "openai_compatible" : "anthropic";
}

export function loadServerConfig() {
  const internalApiToken = required("SOS_INTERNAL_API_TOKEN");
  const webBasicAuthUser = process.env.WEB_BASIC_AUTH_USER || undefined;
  const webBasicAuthPass = process.env.WEB_BASIC_AUTH_PASS || undefined;
  if (!!webBasicAuthUser !== !!webBasicAuthPass) {
    // A half-set pair used to silently disable web auth.
    log.error("WEB_BASIC_AUTH_USER and WEB_BASIC_AUTH_PASS must be set together");
    process.exit(1);
  }
  return {
    port: optionalInt("SOS_SERVER_PORT", 3000),
    /** Interface to listen on. Loopback by default; set 0.0.0.0 to expose. */
    host: optional("SOS_SERVER_HOST", "127.0.0.1"),
    internalApiToken,
    /** Token for the web UI/API. Defaults to the worker token. */
    webApiToken: process.env.SOS_WEB_TOKEN || internalApiToken,
    mongoUri: resolveMongoUri(),
    mongoDb: optional("MONGO_DB", "son_of_steve"),
    slackAppToken: process.env.SLACK_APP_TOKEN || "",
    slackBotToken: process.env.SLACK_BOT_TOKEN || "",
    slackBotUserId: process.env.SLACK_BOT_USER_ID || "",
    slackJobOwner: process.env.SOS_SLACK_JOB_OWNER || process.env.SOS_REQUESTED_BY_SLACK_USER || "",
    slackNotifyUser: process.env.SOS_SLACK_NOTIFY_USER || "",
    discordBotToken: process.env.DISCORD_BOT_TOKEN || "",
    discordBotUserId: process.env.DISCORD_BOT_USER_ID || "",
    discordJobOwner: process.env.SOS_DISCORD_JOB_OWNER || "",
    discordNotifyUser: process.env.SOS_DISCORD_NOTIFY_USER || "",
    jobDefaultLeaseSeconds: optionalInt("JOB_DEFAULT_LEASE_SECONDS", 120),
    jobHeartbeatSeconds: optionalInt("JOB_HEARTBEAT_SECONDS", 15),
    jobMaxRuntimeMinutes: optionalInt("JOB_MAX_RUNTIME_MINUTES", 60),
    jobMaxCiFixAttempts: optionalInt("JOB_MAX_CI_FIX_ATTEMPTS", 2),
    webBasicAuthUser,
    webBasicAuthPass,
    llmProvider: resolveLlmProvider(),
    llmApiKey: process.env.SOS_LLM_API_KEY || process.env.ANTHROPIC_API_KEY || "",
    llmBaseUrl: process.env.SOS_LLM_BASE_URL || "",
    maxThreadMessages: optionalInt("SOS_MAX_THREAD_MESSAGES", 20),
    maxAttachmentSizeMb: optionalInt("SOS_MAX_ATTACHMENT_SIZE_MB", 10),
    workspaceRoot: process.env.SOS_WORKSPACE_ROOT || "",
    repoRegistryPath: process.env.SOS_REPO_REGISTRY || "",
    ghBotLogins: (process.env.SOS_GH_BOT_LOGINS || "son-of-steve,son-of-steve[bot]")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    githubOrg: process.env.SOS_GITHUB_ORG || "",
    githubTeamSlug: process.env.SOS_GITHUB_TEAM_SLUG || "",
    githubUsername: process.env.SOS_GITHUB_USERNAME || "",
    routingConfigPath: process.env.SOS_ROUTING_CONFIG || "",
    modelConfigPath: process.env.SOS_MODEL_CONFIG || "",
    memoryEnabled: optional("SOS_MEMORY_ENABLED", "true") === "true",
    memoryModel: process.env.SOS_MEMORY_MODEL || "",
    memoryRetrievalMaxMemories: optionalInt("SOS_MEMORY_RETRIEVAL_MAX_MEMORIES", 8),
    memoryRetrievalMaxTokens: optionalInt("SOS_MEMORY_RETRIEVAL_MAX_TOKENS", 1500),
    memoryReflectionIntervalHours: optionalInt("SOS_MEMORY_REFLECTION_INTERVAL_HOURS", 24),
    memorySignalDelayMs: optionalInt("SOS_MEMORY_SIGNAL_DELAY_MS", 300000),
  };
}

export type ServerConfig = ReturnType<typeof loadServerConfig>;
