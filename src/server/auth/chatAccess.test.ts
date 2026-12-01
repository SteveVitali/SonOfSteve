import { afterEach, describe, expect, it } from "vitest";
import type { ActionDef, RoutingConfig } from "../routing/routingTypes.js";
import {
  _setChatAccess,
  checkChatAccess,
  isChannelAllowed,
  isOwnerOnlyAction,
  isTrustedContext,
  isTrustedUser,
  loadChatAccess,
  RateLimiter,
  routingConfigForUser,
} from "./chatAccess.js";

const action = (type: string, owner_only?: boolean): ActionDef =>
  ({
    enabled: true,
    description: type,
    parameters: {},
    execution: { type },
    ...(owner_only === undefined ? {} : { owner_only }),
  }) as unknown as ActionDef;

describe("loadChatAccess", () => {
  it("parses lists and the rate limit, defaulting to 30/hour", () => {
    const a = loadChatAccess({
      SOS_ALLOWED_USERS: "U1, U2,,",
      SOS_ALLOWED_CHANNELS: "C1",
      SOS_CHAT_RATE_LIMIT_PER_HOUR: "5",
    });
    expect([...a.allowedUsers]).toEqual(["U1", "U2"]);
    expect([...a.allowedChannels]).toEqual(["C1"]);
    expect(a.rateLimitPerHour).toBe(5);
    expect(loadChatAccess({}).rateLimitPerHour).toBe(30);
    expect(loadChatAccess({ SOS_CHAT_RATE_LIMIT_PER_HOUR: "nope" }).rateLimitPerHour).toBe(30);
  });
});

describe("trust", () => {
  const access = loadChatAccess({ SOS_ALLOWED_USERS: "U_FRIEND" });

  it("trusts the owner and allowed users only", () => {
    expect(isTrustedUser("U_OWNER", "U_OWNER", access)).toBe(true);
    expect(isTrustedUser("U_FRIEND", "U_OWNER", access)).toBe(true);
    expect(isTrustedUser("U_RANDOM", "U_OWNER", access)).toBe(false);
  });

  it("an unset owner trusts nobody (not even an empty user id)", () => {
    expect(isTrustedUser("", "", access)).toBe(false);
    expect(isTrustedUser("U_X", "", access)).toBe(false);
  });

  it("web is always trusted; explicit trusted wins otherwise", () => {
    expect(isTrustedContext({ source: "web", userId: "x", ownerId: "y" })).toBe(true);
    expect(isTrustedContext({ source: "slack", userId: "a", ownerId: "a", trusted: false })).toBe(
      false,
    );
    expect(isTrustedContext({ source: "slack", userId: "a", ownerId: "a" })).toBe(true);
    expect(isTrustedContext({ source: "slack", userId: "", ownerId: "" })).toBe(false);
  });

  it("channels: empty allowlist means everywhere", () => {
    expect(isChannelAllowed("C9", loadChatAccess({}))).toBe(true);
    expect(isChannelAllowed("C9", loadChatAccess({ SOS_ALLOWED_CHANNELS: "C1" }))).toBe(false);
  });
});

describe("owner-only actions", () => {
  it("defaults to owner-only for everything except reply actions", () => {
    expect(isOwnerOnlyAction(action("reply"))).toBe(false);
    expect(isOwnerOnlyAction(action("job_query"))).toBe(true);
    expect(isOwnerOnlyAction(action("research"))).toBe(true);
    expect(isOwnerOnlyAction(action("job_query", false))).toBe(false);
    expect(isOwnerOnlyAction(action("reply", true))).toBe(true);
  });

  it("routingConfigForUser hides owner-only actions from untrusted users", () => {
    const config = {
      system_prompt: "",
      actions: { chat: action("reply"), create_job: action("create_job") },
      custom_actions: { weather: action("webhook", false), deploy: action("shell") },
    } as unknown as RoutingConfig;
    const untrusted = routingConfigForUser(config, false);
    expect(Object.keys(untrusted.actions)).toEqual(["chat"]);
    expect(Object.keys(untrusted.custom_actions)).toEqual(["weather"]);
    expect(routingConfigForUser(config, true)).toBe(config);
  });
});

describe("RateLimiter", () => {
  it("allows N per sliding hour per user", () => {
    let now = 0;
    const rl = new RateLimiter(
      () => 2,
      () => now,
    );
    expect(rl.tryConsume("a")).toBe(true);
    expect(rl.tryConsume("a")).toBe(true);
    expect(rl.tryConsume("a")).toBe(false);
    expect(rl.tryConsume("b")).toBe(true);
    now = 3_600_001;
    expect(rl.tryConsume("a")).toBe(true);
  });

  it("0 disables the limit", () => {
    const rl = new RateLimiter(() => 0);
    for (let i = 0; i < 100; i++) expect(rl.tryConsume("a")).toBe(true);
  });
});

describe("checkChatAccess", () => {
  afterEach(() => _setChatAccess());

  it("drops messages outside allowed channels and rate-limits non-owners", () => {
    _setChatAccess(
      loadChatAccess({ SOS_ALLOWED_CHANNELS: "C_OK", SOS_CHAT_RATE_LIMIT_PER_HOUR: "1" }),
    );
    expect(checkChatAccess({ userId: "U_OWNER", ownerId: "U_OWNER", channelId: "C_NO" })).toEqual({
      ok: false,
      reason: "channel",
      trusted: true,
    });
    const stranger = { userId: "U_RATE_TEST", ownerId: "U_OWNER", channelId: "C_OK" };
    expect(checkChatAccess(stranger)).toEqual({ ok: true, trusted: false });
    expect(checkChatAccess(stranger)).toEqual({
      ok: false,
      reason: "rate_limited",
      trusted: false,
    });
    // The owner is never rate-limited.
    for (let i = 0; i < 5; i++) {
      expect(checkChatAccess({ userId: "U_OWNER", ownerId: "U_OWNER", channelId: "C_OK" }).ok).toBe(
        true,
      );
    }
  });
});
