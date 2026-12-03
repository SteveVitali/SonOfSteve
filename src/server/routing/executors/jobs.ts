import { createLogger } from "../../../shared/logger.js";
import type { JobDoc } from "../../../shared/types.js";
import {
  cancel,
  confirmJob,
  createJobFromDiscord,
  createJobFromSlack,
  createJobFromWeb,
  createRespondToCommentsJob,
  findJobByTaskId,
  promotePr,
  queryJobs,
  retry,
} from "../../jobs/jobService.js";
import type { CommandContext, CommandResult } from "../../slack/commandExecutor.js";
import type { RoutedAction } from "../../slack/messageRouter.js";
import type {
  AgentTaskExecution,
  CreateJobExecution,
  CreateRespondJobExecution,
  JobActionExecution,
  JobListExecution,
  JobQueryExecution,
  ReplyExecution,
} from "../routingTypes.js";
import { renderTemplate } from "../template.js";
import { appendReply, jobOwnerOf, resolveTaskId, tplCtx } from "./context.js";

const log = createLogger("server:routing:executors");

// --- Executor: reply ---

export async function executeReply(
  action: RoutedAction,
  _ctx: CommandContext,
  execDef: ReplyExecution,
): Promise<CommandResult> {
  if (execDef.silent) {
    return { reply: "", actionTaken: `no_op: ${action.args.reason || "not relevant"}` };
  }
  return { reply: action.reply, actionTaken: "chat" };
}

// --- Executor: create_job ---

export async function executeCreateJob(
  action: RoutedAction,
  ctx: CommandContext,
  execDef: CreateJobExecution,
): Promise<CommandResult> {
  try {
    const args = action.args;
    const customInstr = execDef.custom_instructions
      ? renderTemplate(execDef.custom_instructions, tplCtx(action, ctx))
      : undefined;

    let job: JobDoc;
    if (ctx.source === "slack" && ctx.slack) {
      job = (
        await createJobFromSlack({
          event_id: ctx.eventId,
          requested_by: jobOwnerOf(ctx),
          slack_requester: ctx.userId,
          task_text: args.task_text || "(no task description)",
          channel_id: ctx.slack.channelId,
          thread_ts: ctx.slack.threadTs,
          message_ts: ctx.slack.messageTs,
          repo_hint: args.repo_hint,
          test_level: args.test_level,
          reviewers: args.reviewers,
          attachments: ctx.attachments,
          needs_plan: execDef.needs_plan || ctx.untrustedThreadContext === true,
          custom_instructions: customInstr,
        })
      ).job;
    } else if (ctx.source === "discord" && ctx.discord) {
      job = (
        await createJobFromDiscord({
          event_id: ctx.eventId,
          requested_by: jobOwnerOf(ctx),
          discord_requester: ctx.userId,
          task_text: args.task_text || "(no task description)",
          channel_id: ctx.discord.channelId,
          thread_id: ctx.discord.threadId,
          message_id: ctx.discord.messageId,
          guild_id: ctx.discord.guildId,
          repo_hint: args.repo_hint,
          test_level: args.test_level,
          reviewers: args.reviewers,
          attachments: ctx.attachments,
          needs_plan: execDef.needs_plan || ctx.untrustedThreadContext === true,
          custom_instructions: customInstr,
        })
      ).job;
    } else {
      job = await createJobFromWeb({
        requested_by: jobOwnerOf(ctx),
        task_text: args.task_text || "(no task description)",
        repo_hint: args.repo_hint,
        test_level: args.test_level,
        reviewers: args.reviewers,
        needs_plan: execDef.needs_plan,
        custom_instructions: customInstr,
      });
    }

    const reply = renderTemplate(
      execDef.reply_success || "📋 Task queued: `{{task_id:0:8}}…`",
      tplCtx(action, ctx, { task_id: job.task_id }),
    );
    return {
      reply: appendReply(action.reply, reply),
      actionTaken: `created job ${job.task_id}`,
      taskId: job.task_id,
    };
  } catch (err: unknown) {
    log.error("Failed to create job", { error: (err as Error).message });
    const reply = renderTemplate(
      execDef.reply_error || "⚠️ Failed to queue task: {{error}}",
      tplCtx(action, ctx, { error: (err as Error).message }),
    );
    return { reply: appendReply(action.reply, reply), actionTaken: "create_job failed" };
  }
}

// --- Executor: job_action ---

export async function executeJobAction(
  action: RoutedAction,
  ctx: CommandContext,
  execDef: JobActionExecution,
): Promise<CommandResult> {
  const taskId = await resolveTaskId(action.args.task_id || "");
  if (!taskId) {
    const reply = renderTemplate(
      execDef.reply_not_found || "❓ Couldn't find a job matching `{{args.task_id}}`.",
      tplCtx(action, ctx),
    );
    return {
      reply: appendReply(action.reply, reply),
      actionTaken: `${execDef.method}: not found`,
    };
  }

  // Pre-fetch job for status/PR checks and for methods that need it
  const existing = await findJobByTaskId(taskId);

  // Check status requirement
  if (execDef.require_status) {
    if (!existing || existing.status !== execDef.require_status) {
      const reply = renderTemplate(
        execDef.reply_wrong_status ||
          "⚠️ `{{task_id:0:8}}…` has status {{status}}, expected {{require_status}}.",
        tplCtx(action, ctx, {
          task_id: taskId,
          status: existing?.status || "not found",
          require_status: execDef.require_status,
        }),
      );
      return {
        reply: appendReply(action.reply, reply),
        actionTaken: `${execDef.method}: wrong status`,
      };
    }
  }

  // Check PR requirement (independent of status check)
  if (execDef.require_pr && !existing?.pr_urls?.length) {
    const reply = renderTemplate(
      execDef.reply_no_pr || "⚠️ No PR URL on `{{task_id:0:8}}…`.",
      tplCtx(action, ctx, { task_id: taskId }),
    );
    return {
      reply: appendReply(action.reply, reply),
      actionTaken: `${execDef.method}: no pr`,
    };
  }

  // Execute the method
  try {
    let resultTaskId = taskId;
    let prUrl: string | undefined;

    switch (execDef.method) {
      case "cancel": {
        const job = await cancel(taskId);
        if (!job) {
          const reply = renderTemplate(
            execDef.reply_failed || "⚠️ Couldn't perform action on `{{task_id:0:8}}…`.",
            tplCtx(action, ctx, { task_id: taskId }),
          );
          return {
            reply: appendReply(action.reply, reply),
            actionTaken: `${execDef.method}: no-op`,
          };
        }
        break;
      }

      case "retry": {
        const newJob = await retry(taskId);
        if (!newJob) {
          const reply = renderTemplate(
            execDef.reply_failed || "⚠️ Couldn't perform action on `{{task_id:0:8}}…`.",
            tplCtx(action, ctx, { task_id: taskId }),
          );
          return {
            reply: appendReply(action.reply, reply),
            actionTaken: `${execDef.method}: not eligible`,
          };
        }
        resultTaskId = newJob.task_id;
        break;
      }

      case "confirm": {
        await confirmJob(taskId, action.args.revised_task_text);
        break;
      }

      case "promote": {
        prUrl = existing?.pr_urls?.[0];
        if (prUrl) {
          const { promotePr: ghPromotePr } = await import("../../../worker/executor/pr.js");
          ghPromotePr(prUrl, action.args.reviewers);
        }
        await promotePr(taskId, action.args.reviewers);
        break;
      }
    }

    const reply = renderTemplate(
      execDef.reply_success || "✅ Done.",
      tplCtx(action, ctx, { task_id: resultTaskId, pr_url: prUrl }),
    );
    return {
      reply: appendReply(action.reply, reply),
      actionTaken: `${execDef.method}: ${resultTaskId}`,
      taskId: resultTaskId,
    };
  } catch (err: unknown) {
    log.error(`Failed to ${execDef.method} job`, { error: (err as Error).message });
    const reply = renderTemplate(
      execDef.reply_error || "⚠️ Failed: {{error}}",
      tplCtx(action, ctx, { task_id: taskId, error: (err as Error).message }),
    );
    return {
      reply: appendReply(action.reply, reply),
      actionTaken: `${execDef.method} failed`,
    };
  }
}

// --- Executor: job_query ---

export async function executeJobQuery(
  action: RoutedAction,
  ctx: CommandContext,
  execDef: JobQueryExecution,
): Promise<CommandResult> {
  const taskId = await resolveTaskId(action.args.task_id || "");
  if (!taskId) {
    const reply = renderTemplate(
      execDef.reply_not_found || "❓ Couldn't find a job matching `{{args.task_id}}`.",
      tplCtx(action, ctx),
    );
    return { reply: appendReply(action.reply, reply), actionTaken: "job_query: not found" };
  }

  const job = await findJobByTaskId(taskId);
  if (!job) {
    const reply = renderTemplate(
      execDef.reply_not_found || "❓ Job `{{task_id:0:8}}…` not found.",
      tplCtx(action, ctx, { task_id: taskId }),
    );
    return { reply: appendReply(action.reply, reply), actionTaken: "job_query: not found" };
  }

  const template =
    execDef.reply_template || "📊 *`{{task_id:0:8}}…`* — *{{status}}*\nTask: {{task_text:0:120}}";

  const reply = renderTemplate(
    template,
    tplCtx(action, ctx, {
      task_id: job.task_id,
      status: job.status,
      task_text: job.task_text,
      claimed_by: job.claimed_by,
      pr_urls_joined: job.pr_urls?.join(", "),
      pr_url: job.pr_urls?.[0],
      error_message: job.error?.message,
    }),
  );
  return { reply: appendReply(action.reply, reply), actionTaken: `job_status: ${taskId}` };
}

// --- Executor: job_list ---

export async function executeJobList(
  action: RoutedAction,
  _ctx: CommandContext,
  execDef: JobListExecution,
): Promise<CommandResult> {
  const limit = action.args.limit || execDef.default_limit || 5;
  const { jobs } = await queryJobs({ limit });

  if (!jobs.length) {
    const empty = execDef.reply_empty || "_(No jobs found)_";
    return {
      reply: appendReply(action.reply, empty),
      actionTaken: "list_jobs: empty",
    };
  }

  const template =
    execDef.item_template || "• `{{task_id:0:8}}…` *{{status}}* — {{task_text:0:60}}";

  // biome-ignore lint/suspicious/noExplicitAny: dynamic config type
  const lines = jobs.map((j: any) =>
    renderTemplate(template, {
      task_id: j.task_id,
      status: j.status,
      task_text: j.task_text,
      pr_url: j.pr_urls?.[0],
      pr_urls_joined: j.pr_urls?.join(", "),
    }),
  );

  return {
    reply: appendReply(action.reply, lines.join("\n")),
    actionTaken: `list_jobs: ${jobs.length} results`,
  };
}

// --- Executor: create_respond_job ---

export async function executeCreateRespondJob(
  action: RoutedAction,
  ctx: CommandContext,
  execDef: CreateRespondJobExecution,
): Promise<CommandResult> {
  try {
    let prUrl: string | undefined = action.args.pr_url;
    let parentTaskId: string | undefined;

    if (action.args.task_id && !prUrl) {
      const taskId = await resolveTaskId(action.args.task_id);
      if (!taskId) {
        const reply = renderTemplate(
          execDef.reply_not_found || "❓ Couldn't find a job matching `{{args.task_id}}`.",
          tplCtx(action, ctx),
        );
        return {
          reply: appendReply(action.reply, reply),
          actionTaken: "respond_to_pr_comments: not found",
        };
      }
      const parentJob = await findJobByTaskId(taskId);
      if (!parentJob?.pr_urls?.length) {
        const reply = renderTemplate(
          execDef.reply_no_pr || "⚠️ No PR URL on `{{task_id:0:8}}…`.",
          tplCtx(action, ctx, { task_id: taskId }),
        );
        return {
          reply: appendReply(action.reply, reply),
          actionTaken: "respond_to_pr_comments: no pr",
        };
      }
      prUrl = parentJob.pr_urls[0];
      parentTaskId = taskId;
    }

    if (!prUrl) {
      const reply = renderTemplate(
        execDef.reply_missing_input ||
          "⚠️ I need either a task_id or a PR URL to respond to comments.",
        tplCtx(action, ctx),
      );
      return {
        reply: appendReply(action.reply, reply),
        actionTaken: "respond_to_pr_comments: missing input",
      };
    }

    const slackThread =
      ctx.source === "slack" && ctx.slack
        ? { channel_id: ctx.slack.channelId, thread_ts: ctx.slack.threadTs }
        : undefined;
    const discordThread =
      ctx.source === "discord" && ctx.discord
        ? {
            channel_id: ctx.discord.channelId,
            thread_id: ctx.discord.threadId,
            guild_id: ctx.discord.guildId,
          }
        : undefined;
    const job = await createRespondToCommentsJob(
      { requested_by: jobOwnerOf(ctx), pr_url: prUrl, parent_task_id: parentTaskId },
      ctx.source,
      slackThread,
      discordThread,
    );

    const reply = renderTemplate(
      execDef.reply_success ||
        "📋 Respond-to-comments job queued: `{{task_id:0:8}}…`\nPR: {{pr_url}}",
      tplCtx(action, ctx, { task_id: job.task_id, pr_url: prUrl }),
    );
    return {
      reply: appendReply(action.reply, reply),
      actionTaken: `respond_to_pr_comments: ${job.task_id}`,
      taskId: job.task_id,
    };
  } catch (err: unknown) {
    log.error("Failed to create respond-to-comments job", { error: (err as Error).message });
    const reply = renderTemplate(
      execDef.reply_error || "⚠️ Failed: {{error}}",
      tplCtx(action, ctx, { error: (err as Error).message }),
    );
    return {
      reply: appendReply(action.reply, reply),
      actionTaken: "respond_to_pr_comments failed",
    };
  }
}

// --- Executor: agent_task ---

export async function executeAgentTask(
  action: RoutedAction,
  ctx: CommandContext,
  execDef: AgentTaskExecution,
): Promise<CommandResult> {
  try {
    const tc = tplCtx(action, ctx);
    const instructions = renderTemplate(execDef.instructions, tc);
    const taskText = action.args.task_text || instructions.slice(0, 200);
    const repoHint = execDef.repo_hint
      ? renderTemplate(execDef.repo_hint, tc)
      : action.args.repo_hint;

    let job: JobDoc;
    if (ctx.source === "slack" && ctx.slack) {
      job = (
        await createJobFromSlack({
          event_id: ctx.eventId,
          requested_by: jobOwnerOf(ctx),
          slack_requester: ctx.userId,
          task_text: taskText,
          channel_id: ctx.slack.channelId,
          thread_ts: ctx.slack.threadTs,
          message_ts: ctx.slack.messageTs,
          repo_hint: repoHint,
          // biome-ignore lint/suspicious/noExplicitAny: dynamic config type
          test_level: (execDef.test_level || action.args.test_level) as any,
          reviewers: execDef.reviewers || action.args.reviewers,
          attachments: ctx.attachments,
          custom_instructions: instructions,
        })
      ).job;
    } else if (ctx.source === "discord" && ctx.discord) {
      job = (
        await createJobFromDiscord({
          event_id: ctx.eventId,
          requested_by: jobOwnerOf(ctx),
          discord_requester: ctx.userId,
          task_text: taskText,
          channel_id: ctx.discord.channelId,
          thread_id: ctx.discord.threadId,
          message_id: ctx.discord.messageId,
          guild_id: ctx.discord.guildId,
          repo_hint: repoHint,
          // biome-ignore lint/suspicious/noExplicitAny: dynamic config type
          test_level: (execDef.test_level || action.args.test_level) as any,
          reviewers: execDef.reviewers || action.args.reviewers,
          attachments: ctx.attachments,
          custom_instructions: instructions,
        })
      ).job;
    } else {
      job = await createJobFromWeb({
        requested_by: jobOwnerOf(ctx),
        task_text: taskText,
        repo_hint: repoHint,
        // biome-ignore lint/suspicious/noExplicitAny: dynamic config type
        test_level: (execDef.test_level || action.args.test_level) as any,
        reviewers: execDef.reviewers || action.args.reviewers,
        custom_instructions: instructions,
      });
    }

    const reply = renderTemplate(
      execDef.reply_queued || "📋 Task queued: `{{task_id:0:8}}…`",
      tplCtx(action, ctx, { task_id: job.task_id }),
    );
    return {
      reply: appendReply(action.reply, reply),
      actionTaken: `agent_task: ${job.task_id}`,
      taskId: job.task_id,
    };
  } catch (err: unknown) {
    log.error("Failed to create agent task", { error: (err as Error).message });
    const reply = renderTemplate(
      execDef.reply_error || "⚠️ Failed: {{error}}",
      tplCtx(action, ctx, { error: (err as Error).message }),
    );
    return { reply: appendReply(action.reply, reply), actionTaken: "agent_task: failed" };
  }
}
