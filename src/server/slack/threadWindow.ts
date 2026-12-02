/** Which part of a Slack or Discord thread the router sees. */
import type { ThreadMessage } from "./messageRouter.js";

/**
 * The thread up to and including the message being answered. Anything posted
 * after it is dropped, and it's added if the fetch missed it, so the router
 * always answers the mention and never a later (or the bot's own) message.
 */
export function threadUpTo(messages: ThreadMessage[], current: ThreadMessage): ThreadMessage[] {
  const i = messages.findIndex((m) => m.ts === current.ts);
  return i >= 0 ? messages.slice(0, i + 1) : [...messages, current];
}

/** The first message (what the thread is about) and the newest ones, oldest first. */
export function firstAndNewest<T>(messages: T[], limit: number): T[] {
  if (messages.length <= limit) return messages;
  return [messages[0], ...messages.slice(messages.length - Math.max(1, limit - 1))];
}
