import { createLogger } from "../../shared/logger.js";
import type { JobAttachment } from "../../shared/types.js";
import { isOwnerOnlyAction, isTrustedContext, OWNER_ONLY_REPLY } from "../auth/chatAccess.js";
import { executeAction } from "../routing/executors.js";
import { getRoutingConfig } from "../routing/index.js";
import type { RoutedAction } from "./messageRouter.js";

const log = createLogger("server:slack:commands");

export interface CommandResult {
  reply: string;
  actionTaken: string;
  taskId?: string;
  images?: Array<{ url: string; alt?: string }>;
}

export interface CommandContext {
  userId: string;
  ownerId: string;
  /** Queue key for jobs created by this command; unset = `ownerId`. */
  jobOwner?: string;
  source: "slack" | "discord" | "web";
  eventId: string;
  attachments?: JobAttachment[];
  slack?: { channelId: string; threadTs: string; messageTs: string };
  discord?: { channelId: string; threadId: string; messageId: string; guildId?: string };
  web?: { conversationId: string };
  githubUsername?: string;
  githubOrg?: string;
  githubTeamSlug?: string;
  /**
   * Sender is the owner or in SOS_ALLOWED_USERS (see auth/chatAccess.ts).
   * Unset = fall back to `userId === ownerId`. Web requests are always trusted.
   */
  trusted?: boolean;
  /**
   * The thread this came from has messages from untrusted people. Jobs created
   * from it go through plan confirmation so the owner sees the plan first.
   */
  untrustedThreadContext?: boolean;
}

/**
 * Execute a routed action by looking up its execution definition from the
 * YAML routing config and delegating to the appropriate generic executor.
 */
export async function executeCommand(
  action: RoutedAction,
  ctx: CommandContext,
): Promise<CommandResult> {
  const { command } = action;

  try {
    const config = getRoutingConfig();
    const actionDef = config.actions[command] ?? config.custom_actions[command];

    if (!actionDef) {
      // Unknown action — treat as chat (passthrough)
      log.warn("No action definition found in routing config", { command });
      return { reply: action.reply, actionTaken: "chat" };
    }

    if (isOwnerOnlyAction(actionDef) && !isTrustedContext(ctx)) {
      log.warn("Untrusted user attempted owner-only action", {
        command,
        userId: ctx.userId,
        source: ctx.source,
      });
      return { reply: OWNER_ONLY_REPLY, actionTaken: "owner_only: denied" };
    }

    return await executeAction(action, ctx, actionDef.execution);
  } catch (err: unknown) {
    // If routing config is not initialized, fall back to chat
    log.error("Command execution failed", { command, error: (err as Error).message });
    return { reply: action.reply, actionTaken: `${command}: error` };
  }
}
