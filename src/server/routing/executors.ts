/**
 * Generic execution primitives for YAML-driven action routing. Each execution
 * type's executor lives in ./executors/; this file dispatches to them.
 *
 * Each executor is a small function that reads its configuration from the YAML
 * ExecutionDef and performs the corresponding action. The switch statement in
 * commandExecutor.ts is replaced by a lookup into this map.
 */

import { createLogger } from "../../shared/logger.js";
import { isTrustedContext, OWNER_ONLY_REPLY } from "../auth/chatAccess.js";
import type { CommandContext, CommandResult } from "../slack/commandExecutor.js";
import type { RoutedAction } from "../slack/messageRouter.js";
import {
  appendReply,
  initExecutorLLM,
  initImageGenProvider,
  MIN_TASK_ID_PREFIX,
  resolveTaskId,
  tplCtx,
} from "./executors/context.js";
import { executeGithubQuery } from "./executors/github.js";
import { executeGenerateImage } from "./executors/image.js";
import {
  executeAgentTask,
  executeCreateJob,
  executeCreateRespondJob,
  executeJobAction,
  executeJobList,
  executeJobQuery,
  executeReply,
} from "./executors/jobs.js";
import { executeLeaveChannel } from "./executors/leaveChannel.js";
import { executeShell, executeWebhook, shellActionsEnabled } from "./executors/shellWebhook.js";
import { executeResearch } from "./researchExecutor.js";
import type { DispatchExecution, ExecutionDef } from "./routingTypes.js";
import { renderTemplate } from "./template.js";

export {
  initExecutorLLM,
  initImageGenProvider,
  MIN_TASK_ID_PREFIX,
  resolveTaskId,
  shellActionsEnabled,
};

const log = createLogger("server:routing:executors");

// --- Executor: dispatch ---

async function executeDispatch(
  action: RoutedAction,
  ctx: CommandContext,
  execDef: DispatchExecution,
): Promise<CommandResult> {
  // Resolve the dispatch key from args (e.g. "args.query_type" → action.args.query_type)
  const keyPath = execDef.on;
  let dispatchValue: string | undefined;
  if (keyPath.startsWith("args.")) {
    dispatchValue = action.args[keyPath.slice(5)];
  } else {
    dispatchValue = action.args[keyPath];
  }

  if (!dispatchValue || !execDef.routes[dispatchValue]) {
    const reply = renderTemplate(
      execDef.reply_unknown || "⚠️ Unknown dispatch value: {{dispatch_value}}",
      tplCtx(action, ctx, { dispatch_value: dispatchValue }),
    );
    return { reply: appendReply(action.reply, reply), actionTaken: "dispatch: unknown" };
  }

  const subExecDef = execDef.routes[dispatchValue];
  return executeAction(action, ctx, subExecDef);
}

// --- Owner-only guard for job-mutating actions ---

const OWNER_ONLY_EXEC_TYPES = new Set([
  "create_job",
  "job_action",
  "create_respond_job",
  "agent_task",
  "leave_channel",
  "generate_image",
  "research",
  // Run configured commands / call external endpoints with server credentials.
  "shell",
  "webhook",
]);

/**
 * Backstop for execution types that must never run for untrusted users, even
 * if an action marks itself `owner_only: false` (executeCommand checks the
 * action-level flag first).
 */
function requireOwner(ctx: CommandContext, execDef: ExecutionDef): CommandResult | null {
  if (!OWNER_ONLY_EXEC_TYPES.has(execDef.type)) return null;
  if (isTrustedContext(ctx)) return null;
  log.warn("Non-owner attempted job action", {
    userId: ctx.userId,
    ownerId: ctx.ownerId,
    source: ctx.source,
    execType: execDef.type,
  });
  return { reply: OWNER_ONLY_REPLY, actionTaken: "owner_only: denied" };
}

// --- Main dispatch function ---

/**
 * Execute an action based on its ExecutionDef from the YAML config.
 * This is the generic replacement for the switch statement in commandExecutor.ts.
 */
export async function executeAction(
  action: RoutedAction,
  ctx: CommandContext,
  execDef: ExecutionDef,
): Promise<CommandResult> {
  const denied = requireOwner(ctx, execDef);
  if (denied) return denied;

  switch (execDef.type) {
    case "reply":
      return executeReply(action, ctx, execDef);
    case "create_job":
      return executeCreateJob(action, ctx, execDef);
    case "job_action":
      return executeJobAction(action, ctx, execDef);
    case "job_query":
      return executeJobQuery(action, ctx, execDef);
    case "job_list":
      return executeJobList(action, ctx, execDef);
    case "create_respond_job":
      return executeCreateRespondJob(action, ctx, execDef);
    case "github_query":
      return executeGithubQuery(action, ctx, execDef);
    case "shell":
      return executeShell(action, ctx, execDef);
    case "webhook":
      return executeWebhook(action, ctx, execDef);
    case "agent_task":
      return executeAgentTask(action, ctx, execDef);
    case "leave_channel":
      return executeLeaveChannel(action, ctx, execDef);
    case "dispatch":
      return executeDispatch(action, ctx, execDef);
    case "generate_image":
      return executeGenerateImage(action, ctx, execDef);
    case "research":
      return executeResearch(action, ctx, execDef);
    default:
      // biome-ignore lint/suspicious/noExplicitAny: dynamic config type
      log.warn("Unknown execution type", { type: (execDef as any).type });
      return { reply: action.reply, actionTaken: "unknown_execution_type" };
  }
}
