import type { ConversationMessage } from "../../api.js";

export function mergeSentMessages(
  messages: readonly ConversationMessage[],
  pendingId: string,
  userMessage: ConversationMessage,
  assistantMessage: ConversationMessage,
): ConversationMessage[] {
  // Reserve the pending slot for the confirmed user message. A poll can
  // already have appended either ID between job notifications.
  const byId = new Map<string, ConversationMessage>();
  for (const message of messages) {
    const entry = message.id === pendingId ? userMessage : message;
    byId.set(entry.id, entry);
  }
  byId.set(userMessage.id, userMessage);
  byId.set(assistantMessage.id, assistantMessage);
  return [...byId.values()];
}
