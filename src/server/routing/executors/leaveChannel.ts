import { createLogger } from "../../../shared/logger.js";
import type { CommandContext, CommandResult } from "../../slack/commandExecutor.js";
import type { RoutedAction } from "../../slack/messageRouter.js";
import type { LeaveChannelExecution } from "../routingTypes.js";
import { renderTemplate } from "../template.js";
import { appendReply, tplCtx } from "./context.js";

const log = createLogger("server:routing:executors");

// --- Executor: leave_channel ---

export async function executeLeaveChannel(
  action: RoutedAction,
  ctx: CommandContext,
  execDef: LeaveChannelExecution,
): Promise<CommandResult> {
  if (ctx.source !== "slack" || !ctx.slack) {
    const reply = renderTemplate(
      execDef.reply_not_slack || "I can only leave Slack channels — this doesn't appear to be one.",
      tplCtx(action, ctx),
    );
    return { reply: appendReply(action.reply, reply), actionTaken: "leave_channel: not slack" };
  }

  try {
    const botToken = process.env.SLACK_BOT_TOKEN;
    if (!botToken) {
      throw new Error("SLACK_BOT_TOKEN not configured");
    }
    const { WebClient } = await import("@slack/web-api");
    const client = new WebClient(botToken);
    await client.conversations.leave({ channel: ctx.slack.channelId });

    const reply = renderTemplate(
      execDef.reply_success || "Alright, I'm out. ✌️",
      tplCtx(action, ctx),
    );
    return {
      reply: appendReply(action.reply, reply),
      actionTaken: `leave_channel: ${ctx.slack.channelId}`,
    };
  } catch (err: unknown) {
    log.error("Failed to leave channel", {
      error: (err as Error).message,
      channel: ctx.slack.channelId,
    });
    const reply = renderTemplate(
      execDef.reply_error || "Couldn't leave the channel: {{error}}",
      tplCtx(action, ctx, { error: (err as Error).message }),
    );
    return { reply: appendReply(action.reply, reply), actionTaken: "leave_channel: failed" };
  }
}
