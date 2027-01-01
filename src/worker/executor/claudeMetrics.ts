import { computeTokenCost } from "../../shared/modelPricing.js";
import type { ClaudeSession, JobMetrics } from "../../shared/types.js";
import type { ClaudeResult } from "./claude.js";

export function toClaudeSession(
  result: ClaudeResult,
  phase: ClaudeSession["phase"],
): ClaudeSession {
  const session: ClaudeSession = { phase, duration_ms: result.duration_ms };
  if (result.model) session.model = result.model;
  if (result.input_tokens != null) session.input_tokens = result.input_tokens;
  if (result.cache_read_input_tokens != null)
    session.cache_read_input_tokens = result.cache_read_input_tokens;
  if (result.cache_creation_input_tokens != null)
    session.cache_creation_input_tokens = result.cache_creation_input_tokens;
  if (result.output_tokens != null) session.output_tokens = result.output_tokens;
  if (result.duration_api_ms != null) session.duration_api_ms = result.duration_api_ms;
  if (result.num_turns != null) session.num_turns = result.num_turns;
  if (result.cost_usd != null) {
    session.cost_usd = result.cost_usd;
    session.cost_source = "provider";
  } else if (result.model && result.input_tokens != null && result.output_tokens != null) {
    const computed = computeTokenCost(
      result.model,
      result.input_tokens,
      result.output_tokens,
      result,
    );
    if (computed != null) {
      session.cost_usd = computed;
      session.cost_source = "computed";
    }
  }
  return session;
}

export function claudeMetrics(sessions: ClaudeSession[]): NonNullable<JobMetrics["claude"]> {
  // Keep unreported counts absent and preserve an explicit zero.
  function total(
    field:
      | "input_tokens"
      | "cache_read_input_tokens"
      | "cache_creation_input_tokens"
      | "output_tokens"
      | "cost_usd",
  ) {
    let sum: number | undefined;
    for (const session of sessions) {
      const value = session[field];
      if (value != null) sum = (sum ?? 0) + value;
    }
    return sum;
  }

  const cost = total("cost_usd");
  const hasProviderCost = sessions.some((session) => session.cost_source === "provider");
  return {
    sessions,
    total_input_tokens: total("input_tokens"),
    total_cache_read_input_tokens: total("cache_read_input_tokens"),
    total_cache_creation_input_tokens: total("cache_creation_input_tokens"),
    total_output_tokens: total("output_tokens"),
    total_cost_usd: cost,
    cost_source: hasProviderCost ? "provider" : cost != null ? "computed" : undefined,
  };
}
