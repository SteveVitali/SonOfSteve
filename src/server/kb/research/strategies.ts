/**
 * Predefined research strategy profiles.
 * Each profile balances quality vs cost vs latency.
 */

import type { ResearchConfig, ResearchStrategy } from "../../../shared/researchTypes.js";

export const STRATEGY_PROFILES: Record<ResearchStrategy, ResearchConfig> = {
  simple: {
    strategy: "simple",
    max_iterations: 1,
    max_llm_calls: 3,
    max_retrieval_calls: 10,
    max_wall_time_ms: 10_000,
    enable_decomposition: false,
    enable_hyde: true,
    enable_step_back: false,
    enable_crag: true,
    enable_ircot: false,
    max_chunks_per_query: 5,
    min_similarity_score: 0.3,
    dedup_threshold: 0.92,
  },

  deep: {
    strategy: "deep",
    max_iterations: 3,
    max_llm_calls: 10,
    max_retrieval_calls: 20,
    max_wall_time_ms: 30_000,
    enable_decomposition: true,
    enable_hyde: true,
    enable_step_back: true,
    enable_crag: true,
    enable_ircot: true,
    max_chunks_per_query: 8,
    min_similarity_score: 0.25,
    dedup_threshold: 0.9,
  },

  agent: {
    strategy: "agent",
    max_iterations: 8,
    max_llm_calls: 20,
    max_retrieval_calls: 30,
    max_wall_time_ms: 60_000,
    enable_decomposition: true,
    enable_hyde: true,
    enable_step_back: true,
    enable_crag: true,
    enable_ircot: true,
    max_chunks_per_query: 10,
    min_similarity_score: 0.2,
    dedup_threshold: 0.88,
  },
};

/** Bounds for numeric overrides a caller may set (inclusive). */
const NUMERIC_LIMITS: Record<string, [number, number]> = {
  max_iterations: [1, 10],
  max_llm_calls: [1, 30],
  max_retrieval_calls: [1, 50],
  max_wall_time_ms: [1_000, 120_000],
  max_chunks_per_query: [1, 20],
  min_similarity_score: [0, 1],
  dedup_threshold: [0.5, 1],
};

const BOOLEAN_KEYS = new Set([
  "enable_decomposition",
  "enable_hyde",
  "enable_step_back",
  "enable_crag",
  "enable_ircot",
]);

/** Plausible model identifiers (provider/model names, versions, region prefixes). */
const MODEL_ID = /^[A-Za-z0-9][\w.:/@-]{0,127}$/;

/**
 * Keep only known, well-typed override fields and clamp budgets, so a caller
 * can't lift cost caps. `model` is kept only if it looks like a model ID (the
 * Research Playground's model picker); `strategy` is never taken from overrides.
 */
export function sanitizeResearchOverrides(raw: unknown): Partial<ResearchConfig> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const limits = NUMERIC_LIMITS[key];
    if (limits && typeof value === "number" && Number.isFinite(value)) {
      out[key] = Math.min(limits[1], Math.max(limits[0], value));
    } else if (BOOLEAN_KEYS.has(key) && typeof value === "boolean") {
      out[key] = value;
    } else if (key === "model" && typeof value === "string" && MODEL_ID.test(value)) {
      out[key] = value;
    }
  }
  return out as Partial<ResearchConfig>;
}

export function isResearchStrategy(value: unknown): value is ResearchStrategy {
  return typeof value === "string" && Object.hasOwn(STRATEGY_PROFILES, value);
}

/**
 * Get a strategy config with optional (sanitized) overrides. Unknown
 * strategies fall back to "simple".
 */
export function getStrategyConfig(
  strategy: ResearchStrategy,
  overrides?: Partial<ResearchConfig>,
): ResearchConfig {
  const name: ResearchStrategy = isResearchStrategy(strategy) ? strategy : "simple";
  return { ...STRATEGY_PROFILES[name], ...sanitizeResearchOverrides(overrides), strategy: name };
}
