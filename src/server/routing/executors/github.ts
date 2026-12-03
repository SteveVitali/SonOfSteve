import { createLogger } from "../../../shared/logger.js";
import type { GithubQueryType } from "../../../shared/types.js";
import { GITHUB_INSTANT_QUERIES, GITHUB_SUMMARY_QUERIES } from "../../../shared/types.js";
import { formatInstantQueryFromMongo } from "../../github/mongoFormatting.js";
import { executeInstantQueryFromMongo } from "../../github/mongoQueries.js";
import { executeRecapInline } from "../../github/recapService.js";
import type { CommandContext, CommandResult } from "../../slack/commandExecutor.js";
import type { RoutedAction } from "../../slack/messageRouter.js";
import type { GithubQueryExecution } from "../routingTypes.js";
import { renderTemplate } from "../template.js";
import { appendReply, getRecapProvider, tplCtx } from "./context.js";

const log = createLogger("server:routing:executors");

// --- Executor: github_query ---

export async function executeGithubQuery(
  action: RoutedAction,
  ctx: CommandContext,
  execDef: GithubQueryExecution,
): Promise<CommandResult> {
  const queryType = action.args.query_type as GithubQueryType;
  if (!queryType) {
    return {
      reply: appendReply(action.reply, "⚠️ Missing query_type for GitHub query."),
      actionTaken: "github: missing query_type",
    };
  }

  const instantTypes = execDef.instant_types || [...GITHUB_INSTANT_QUERIES];
  const summaryTypes = execDef.summary_types || [...GITHUB_SUMMARY_QUERIES];

  // Pass only what the user asked for. The org, team and username otherwise
  // come from resolveGitHubConfig (Settings > env > default), as for sync and
  // the UI; ctx.github* hold only the env values, so passing them as overrides
  // would beat Settings.

  // Instant queries — read from MongoDB
  if (instantTypes.includes(queryType)) {
    try {
      const result = await executeInstantQueryFromMongo(queryType, {
        org: action.args.org,
        team_slug: action.args.team_slug,
        time_range: action.args.time_range,
      });
      const formatted = formatInstantQueryFromMongo(result);
      return {
        reply: action.reply ? appendReply(action.reply, formatted) : formatted,
        actionTaken: `github: ${queryType} (${result.prs.length} results)`,
      };
    } catch (err: unknown) {
      log.error("GitHub instant query failed", { queryType, error: (err as Error).message });
      const reply = renderTemplate(
        execDef.reply_error || "⚠️ GitHub query failed: {{error}}",
        tplCtx(action, ctx, { error: (err as Error).message }),
      );
      return {
        reply: appendReply(action.reply, reply),
        actionTaken: `github: ${queryType} failed`,
      };
    }
  }

  // Summary queries — execute inline via MongoDB + LLM provider
  if (summaryTypes.includes(queryType)) {
    const recapLlmProvider = getRecapProvider();
    if (!recapLlmProvider) {
      log.warn("Recap requested but LLM provider not initialized");
      return {
        reply: appendReply(action.reply, "⚠️ Recap unavailable — LLM provider not configured."),
        actionTaken: `github: ${queryType} no_llm`,
      };
    }

    try {
      const formatted = await executeRecapInline(
        queryType as "my_recap" | "team_recap" | "user_recap",
        {
          org: action.args.org,
          team_slug: action.args.team_slug,
          github_username: action.args.github_username,
          time_range: action.args.time_range,
        },
        recapLlmProvider,
      );
      return {
        reply: action.reply ? appendReply(action.reply, formatted) : formatted,
        actionTaken: `github: ${queryType} (inline)`,
      };
    } catch (err: unknown) {
      log.error("GitHub inline recap failed", { queryType, error: (err as Error).message });
      const reply = renderTemplate(
        execDef.reply_error || "⚠️ Recap generation failed: {{error}}",
        tplCtx(action, ctx, { error: (err as Error).message }),
      );
      return {
        reply: appendReply(action.reply, reply),
        actionTaken: `github: ${queryType} failed`,
      };
    }
  }

  const reply = renderTemplate(
    execDef.reply_unknown_type || "⚠️ Unknown GitHub query type: {{query_type}}",
    tplCtx(action, ctx, { query_type: queryType }),
  );
  return {
    reply: appendReply(action.reply, reply),
    actionTaken: `github: unknown query_type ${queryType}`,
  };
}
