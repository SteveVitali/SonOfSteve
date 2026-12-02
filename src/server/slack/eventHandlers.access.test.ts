import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _setChatAccess, loadChatAccess, RATE_LIMITED_REPLY } from "../auth/chatAccess.js";
import type { ServerConfig } from "../config.js";

const routeMessage = vi.fn();
const executeCommand = vi.fn();
const onInteractionComplete = vi.fn().mockResolvedValue(undefined);

vi.mock("./messageRouter.js", () => ({
  routeMessage: (...a: unknown[]) => routeMessage(...a),
  formatRoutingError: (m: string) => `error: ${m}`,
}));
vi.mock("./commandExecutor.js", () => ({
  executeCommand: (...a: unknown[]) => executeCommand(...a),
}));
vi.mock("../memory/index.js", () => ({
  onInteractionComplete: (...a: unknown[]) => onInteractionComplete(...a),
}));

const { createAppMentionHandler } = await import("./eventHandlers.js");

const config = {
  slackBotUserId: "UBOT",
  slackJobOwner: "U_OWNER",
  maxThreadMessages: 20,
  maxAttachmentSizeMb: 10,
} as unknown as ServerConfig;

function mention(user: string, channel = "C1") {
  return { user, channel, text: "<@UBOT> do the thing", ts: `${Math.random()}` };
}

describe("Slack mention access control", () => {
  beforeEach(() => {
    routeMessage.mockReset().mockResolvedValue({ command: "chat", args: {}, reply: "hi" });
    executeCommand.mockReset().mockResolvedValue({ reply: "hi", actionTaken: "chat" });
    onInteractionComplete.mockClear();
  });

  afterEach(() => _setChatAccess());

  it("routes the owner as trusted and records memory", async () => {
    _setChatAccess(loadChatAccess({}));
    await createAppMentionHandler(config)(mention("U_OWNER") as never, "e1");
    expect(routeMessage.mock.calls[0][4]).toMatchObject({ trusted: true });
    expect(executeCommand.mock.calls[0][1]).toMatchObject({ trusted: true, ownerId: "U_OWNER" });
    expect(onInteractionComplete).toHaveBeenCalledTimes(1);
  });

  it("routes strangers as untrusted and never records their messages as the owner's memory", async () => {
    _setChatAccess(loadChatAccess({}));
    await createAppMentionHandler(config)(mention("U_STRANGER") as never, "e2");
    expect(routeMessage.mock.calls[0][4]).toMatchObject({ trusted: false });
    expect(executeCommand.mock.calls[0][1]).toMatchObject({ trusted: false });
    expect(onInteractionComplete).not.toHaveBeenCalled();
  });

  it("SOS_ALLOWED_USERS are trusted but still not recorded as the owner", async () => {
    _setChatAccess(loadChatAccess({ SOS_ALLOWED_USERS: "U_FRIEND" }));
    await createAppMentionHandler(config)(mention("U_FRIEND") as never, "e3");
    expect(routeMessage.mock.calls[0][4]).toMatchObject({ trusted: true });
    expect(onInteractionComplete).not.toHaveBeenCalled();
  });

  it("ignores channels outside SOS_ALLOWED_CHANNELS without calling the LLM", async () => {
    _setChatAccess(loadChatAccess({ SOS_ALLOWED_CHANNELS: "C_OK" }));
    const res = await createAppMentionHandler(config)(mention("U_OWNER", "C_OTHER") as never, "e4");
    expect(res.reply).toBe("");
    expect(routeMessage).not.toHaveBeenCalled();
  });

  it("rate-limits non-owners before routing", async () => {
    _setChatAccess(loadChatAccess({ SOS_CHAT_RATE_LIMIT_PER_HOUR: "1" }));
    const handler = createAppMentionHandler(config);
    await handler(mention("U_SPAMMER") as never, "e5");
    const res = await handler(mention("U_SPAMMER") as never, "e6");
    expect(res.reply).toBe(RATE_LIMITED_REPLY);
    expect(routeMessage).toHaveBeenCalledTimes(1);
  });
});

describe("Slack mention in a thread", () => {
  afterEach(() => _setChatAccess());

  it("gives the router the thread ending with the mention itself", async () => {
    _setChatAccess(loadChatAccess({}));
    routeMessage.mockReset().mockResolvedValue({ command: "chat", args: {}, reply: "hi" });
    executeCommand.mockReset().mockResolvedValue({ reply: "hi", actionTaken: "chat" });
    const fetchThread = vi.fn().mockResolvedValue([
      { user: "U_OWNER", text: "fix the bug", ts: "1.0", files: [] },
      { user: "UBOT", text: "Queued", ts: "2.0", files: [] },
    ]);
    const event = { ...mention("U_OWNER"), ts: "3.0", thread_ts: "1.0" };
    await createAppMentionHandler(config, { fetchThread } as never)(event as never, "e7");

    const thread = routeMessage.mock.calls[0][2] as { text: string; isBot: boolean }[];
    expect(thread).toHaveLength(3);
    expect(thread.at(-1)).toMatchObject({ text: "do the thing", isBot: false });
  });
});
