import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildRoutingMessages } from "./messageRouter.js";
import { firstAndNewest, threadUpTo } from "./threadWindow.js";

const replies = vi.fn();
vi.mock("@slack/web-api", () => ({
  WebClient: class {
    conversations = { replies };
  },
}));
const { createSlackPoster } = await import("./slackClient.js");

const msg = (ts: string, isBot = false) => ({
  user: isBot ? "UBOT" : "U1",
  text: `m${ts}`,
  ts,
  isBot,
});

describe("threadUpTo", () => {
  const current = msg("3");

  it("ends with the message being answered, dropping later ones", () => {
    const thread = [msg("1"), msg("2", true), msg("3"), msg("4", true)];
    expect(threadUpTo(thread, current).map((m) => m.ts)).toEqual(["1", "2", "3"]);
  });

  it("adds it when the fetch missed it", () => {
    expect(threadUpTo([msg("1"), msg("2", true)], current).map((m) => m.ts)).toEqual([
      "1",
      "2",
      "3",
    ]);
  });
});

describe("firstAndNewest", () => {
  it("keeps the first message and the newest ones", () => {
    expect(firstAndNewest([1, 2, 3, 4, 5, 6], 3)).toEqual([1, 5, 6]);
    expect(firstAndNewest([1, 2, 3], 3)).toEqual([1, 2, 3]);
  });
});

describe("buildRoutingMessages", () => {
  it("starts with a user message even when the window starts with the bot's", () => {
    const out = buildRoutingMessages("", "U1", [msg("1", true), msg("2")]);
    expect(out.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(out[2].content).toBe("[U1]: m2");
  });
});

describe("Slack fetchThread", () => {
  beforeEach(() => replies.mockReset());

  it("reads past the first page, so a long thread includes its newest messages", async () => {
    const raw = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => ({
        user: "U1",
        text: "x",
        ts: `${from + i}`,
      }));
    replies
      .mockResolvedValueOnce({ messages: raw(1, 200), response_metadata: { next_cursor: "c2" } })
      .mockResolvedValueOnce({ messages: raw(201, 230), response_metadata: { next_cursor: "" } });

    const thread = await createSlackPoster("xoxb-test").fetchThread("C1", "1", 20);

    expect(replies.mock.calls.map((c) => c[0].cursor)).toEqual([undefined, "c2"]);
    expect(thread).toHaveLength(20);
    expect(thread[0].ts).toBe("1");
    expect(thread.at(-1)?.ts).toBe("230");
  });

  it("stops after a bounded number of pages", async () => {
    replies.mockResolvedValue({
      messages: [{ user: "U1", text: "x", ts: "1" }],
      response_metadata: { next_cursor: "more" },
    });
    await createSlackPoster("xoxb-test").fetchThread("C1", "1", 20);
    expect(replies).toHaveBeenCalledTimes(10);
  });
});
