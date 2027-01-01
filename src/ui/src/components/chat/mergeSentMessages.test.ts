import { describe, expect, it } from "vitest";
import type { ConversationMessage } from "../../api.js";
import { mergeSentMessages } from "./mergeSentMessages.js";

describe("mergeSentMessages", () => {
  const pending: ConversationMessage = {
    id: "pending-1",
    role: "user",
    text: "Status?",
    at: "2026-01-01T12:00:00Z",
  };
  const user = { ...pending, id: "user-1" };
  const reply: ConversationMessage = {
    id: "answer-1",
    role: "assistant",
    text: "Ready.",
    at: "2026-01-01T12:00:45Z",
  };

  it("replaces the pending message and keeps an earlier send with the same text", () => {
    const earlier = { ...user, id: "user-0" };
    expect(mergeSentMessages([earlier, pending], pending.id, user, reply)).toEqual([
      earlier,
      user,
      reply,
    ]);
  });

  it("keeps one user message when a poll lands during a slow reply", () => {
    const notice: ConversationMessage = { ...reply, id: "notice", role: "system", text: "Queued" };
    const messages = Object.freeze([pending, user, notice]);
    expect(mergeSentMessages(messages, pending.id, user, reply)).toEqual([user, notice, reply]);
  });

  it("uses the send response in place when a poll already returned both messages", () => {
    const later = { ...reply, id: "later" };
    const messages = [pending, user, { ...reply, text: "Working" }, later];
    expect(mergeSentMessages(messages, pending.id, user, reply)).toEqual([user, reply, later]);
  });

  it("keeps the user before the reply if only the reply was polled", () => {
    expect(mergeSentMessages([pending, reply], pending.id, user, reply)).toEqual([user, reply]);
  });
});
