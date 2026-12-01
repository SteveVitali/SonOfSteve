/**
 * Who may do what from Slack and Discord.
 *
 * - **Trusted users** are the configured owner plus `SOS_ALLOWED_USERS`. They
 *   can use every action. Everyone else can only chat (actions whose
 *   execution type is `reply`, unless an action sets `owner_only: false`),
 *   gets no jobs, memory or knowledge-base context in the routing prompt, and
 *   is rate-limited.
 * - **Channels:** if `SOS_ALLOWED_CHANNELS` is set, the bot ignores mentions
 *   everywhere else.
 * - **Rate limit:** `SOS_CHAT_RATE_LIMIT_PER_HOUR` messages per user per hour
 *   (default 30; the owner is exempt; 0 disables the limit).
 *
 * Web requests are authenticated separately and always act as the owner.
 */
import type { ActionDef, RoutingConfig } from "../routing/routingTypes.js";

export interface ChatAccessConfig {
  allowedUsers: Set<string>;
  /** Empty = every channel the bot is in. */
  allowedChannels: Set<string>;
  rateLimitPerHour: number;
}

function csvSet(value: string | undefined): Set<string> {
  return new Set(
    (value ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

export function loadChatAccess(env: NodeJS.ProcessEnv = process.env): ChatAccessConfig {
  const limit = Number.parseInt(env.SOS_CHAT_RATE_LIMIT_PER_HOUR ?? "", 10);
  return {
    allowedUsers: csvSet(env.SOS_ALLOWED_USERS),
    allowedChannels: csvSet(env.SOS_ALLOWED_CHANNELS),
    rateLimitPerHour: Number.isFinite(limit) && limit >= 0 ? limit : 30,
  };
}

let cached: ChatAccessConfig | null = null;

/** Process-wide access config (env is read once). */
export function getChatAccess(): ChatAccessConfig {
  cached ??= loadChatAccess();
  return cached;
}

/** Test hook: replace (or with no argument, reload) the cached config. */
export function _setChatAccess(cfg?: ChatAccessConfig): void {
  cached = cfg ?? null;
}

/** The owner, or a user listed in SOS_ALLOWED_USERS. An unset owner trusts no one. */
export function isTrustedUser(
  userId: string,
  ownerId: string,
  access: ChatAccessConfig = getChatAccess(),
): boolean {
  if (!userId) return false;
  return (ownerId !== "" && userId === ownerId) || access.allowedUsers.has(userId);
}

export function isChannelAllowed(
  channelId: string,
  access: ChatAccessConfig = getChatAccess(),
): boolean {
  return access.allowedChannels.size === 0 || access.allowedChannels.has(channelId);
}

/**
 * Whether an action is restricted to trusted users. Explicit `owner_only` wins;
 * otherwise only plain `reply` actions (chat, no_op) are open to everyone.
 */
export function isOwnerOnlyAction(action: ActionDef): boolean {
  return action.owner_only ?? action.execution.type !== "reply";
}

/** The routing config with actions this user may not trigger removed. */
export function routingConfigForUser(config: RoutingConfig, trusted: boolean): RoutingConfig {
  if (trusted) return config;
  const keep = (actions: Record<string, ActionDef>) =>
    Object.fromEntries(Object.entries(actions).filter(([, a]) => !isOwnerOnlyAction(a)));
  return { ...config, actions: keep(config.actions), custom_actions: keep(config.custom_actions) };
}

/** Sliding one-hour window of request timestamps per user. */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limitPerHour: () => number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Record a request; false if the user is over the limit (the request isn't counted). */
  tryConsume(userId: string): boolean {
    const limit = this.limitPerHour();
    if (limit === 0) return true;
    const cutoff = this.now() - 3_600_000;
    const recent = (this.hits.get(userId) ?? []).filter((t) => t > cutoff);
    if (recent.length >= limit) {
      this.hits.set(userId, recent);
      return false;
    }
    recent.push(this.now());
    this.hits.set(userId, recent);
    return true;
  }
}

const limiter = new RateLimiter(() => getChatAccess().rateLimitPerHour);

/**
 * Gate one inbound chat message. Returns `trusted` for downstream checks, or a
 * reason the message should be dropped (`channel`) or answered with a notice
 * (`rate_limited`).
 */
export function checkChatAccess(input: {
  userId: string;
  ownerId: string;
  channelId: string;
}):
  | { ok: true; trusted: boolean }
  | { ok: false; reason: "channel" | "rate_limited"; trusted: boolean } {
  const access = getChatAccess();
  const trusted = isTrustedUser(input.userId, input.ownerId, access);
  if (!isChannelAllowed(input.channelId, access)) return { ok: false, reason: "channel", trusted };
  const isOwner = input.ownerId !== "" && input.userId === input.ownerId;
  if (!isOwner && !limiter.tryConsume(input.userId)) {
    return { ok: false, reason: "rate_limited", trusted };
  }
  return { ok: true, trusted };
}

/** Whether the sender of a routed command may use owner-only actions. */
export function isTrustedContext(ctx: {
  source: "slack" | "discord" | "web";
  userId: string;
  ownerId: string;
  trusted?: boolean;
}): boolean {
  if (ctx.source === "web") return true; // authenticated web UI acts as the owner
  if (ctx.trusted !== undefined) return ctx.trusted;
  return ctx.ownerId !== "" && ctx.userId === ctx.ownerId;
}

export const OWNER_ONLY_REPLY =
  "⛔ Sorry, only the bot's owner (or users in SOS_ALLOWED_USERS) can do that.";

export const RATE_LIMITED_REPLY =
  "⏳ You've hit the hourly message limit for this bot. Try again later.";
