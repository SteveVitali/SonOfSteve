/**
 * Model pricing lookup for cost estimation.
 * Prices are per token in USD, from public pricing (2026-12).
 * Used only as a fallback when the provider doesn't report a cost (Claude
 * Code reports `total_cost_usd` itself).
 */

interface ModelPrice {
  input_per_token: number;
  output_per_token: number;
  cache_read_per_token: number;
}

// Claude cache reads normally cost 10% of input. Some families have lower rates.
// https://platform.claude.com/docs/en/about-claude/pricing
const perMTok = (input: number, output: number, cacheRead = input * 0.1): ModelPrice => ({
  input_per_token: input / 1e6,
  output_per_token: output / 1e6,
  cache_read_per_token: cacheRead / 1e6,
});

/**
 * Prices by model family. A model matches a family when its normalized ID
 * equals the key or continues it with "-" (a date or version suffix); the
 * longest matching key wins, so "claude-opus-4-5" never falls back to the
 * pricier "claude-opus-4".
 */
const FAMILY_PRICES: Record<string, ModelPrice> = {
  "claude-fable-5-2": perMTok(8, 40, 0.2),
  "claude-fable-5-1": perMTok(10, 50, 0.25),
  "claude-fable-5": perMTok(10, 50),
  "claude-opus-5-6": perMTok(4, 20, 0.2),
  "claude-opus-5-5": perMTok(4, 20, 0.2),
  "claude-opus-5": perMTok(5, 25),
  "claude-opus-4-8": perMTok(5, 25),
  "claude-opus-4-7": perMTok(5, 25),
  "claude-opus-4-6": perMTok(5, 25),
  "claude-opus-4-5": perMTok(5, 25),
  "claude-opus-4-1": perMTok(15, 75),
  "claude-opus-4": perMTok(15, 75),
  "claude-sonnet-5-6": perMTok(2, 10, 0.1),
  "claude-sonnet-5-5": perMTok(2, 10, 0.1),
  "claude-sonnet-5": perMTok(2, 10),
  "claude-sonnet-4": perMTok(3, 15),
  // Haiku 5.5 has a second rate card above 100K-token prompts ($0.50/$2.50);
  // the lower card is used here.
  "claude-haiku-5-5": perMTok(0.1, 0.5),
  "claude-haiku-4-5": perMTok(1, 5),
  "claude-3-7-sonnet": perMTok(3, 15),
  "claude-3-5-sonnet": perMTok(3, 15),
  "claude-3-5-haiku": perMTok(0.8, 4),
  "claude-3-opus": perMTok(15, 75),
  "claude-3-haiku": perMTok(0.25, 1.25),
  // Common models for the OpenAI-compatible roles (research, memory, context).
  "gpt-4-1": perMTok(2, 8),
  "gpt-4-1-mini": perMTok(0.4, 1.6),
  "gpt-4-1-nano": perMTok(0.1, 0.4),
  "gpt-4o": perMTok(2.5, 10),
  "gpt-4o-mini": perMTok(0.15, 0.6),
  "amazon.nova-micro": perMTok(0.035, 0.14),
  "amazon.nova-lite": perMTok(0.06, 0.24),
  "amazon.nova-pro": perMTok(0.8, 3.2),
};

const FAMILIES_LONGEST_FIRST = Object.keys(FAMILY_PRICES).sort((a, b) => b.length - a.length);

/**
 * Normalize provider-specific spellings: Bedrock/Vertex prefixes and
 * suffixes ("anthropic.claude-…-v1:0", "claude-…@20251001"), gateway
 * prefixes ("anthropic/claude-…"), and dotted aliases ("claude-opus-4.5").
 */
export function normalizeModelId(model: string): string {
  let m = model.trim().toLowerCase();
  m = m.replace(/^.*\//, ""); // "anthropic/claude-…"
  m = m.replace(/^(?:[a-z]{2,4}\.)?anthropic\./, ""); // "us.anthropic.claude-…"
  m = m.replace(/[@:].*$/, ""); // "@20251001", ":0"
  m = m.replace(/-v\d+$/, "");
  return m.replace(/(\d)\.(\d)/g, "$1-$2");
}

function findPrice(model: string): ModelPrice | null {
  const m = normalizeModelId(model);
  for (const key of FAMILIES_LONGEST_FIRST) {
    if (m === key || m.startsWith(`${key}-`)) return FAMILY_PRICES[key];
  }
  return null;
}

/**
 * Compute estimated cost in USD from token counts and model name.
 * Returns null if the model is unknown.
 */
export function computeTokenCost(
  model: string,
  inputTokens: number,
  outputTokens: number,
  cache?: {
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_creation_1h_input_tokens?: number;
  },
): number | null {
  const price = findPrice(model);
  if (!price) return null;
  const base = inputTokens * price.input_per_token + outputTokens * price.output_per_token;
  if (!cache || !normalizeModelId(model).startsWith("claude-")) return base;

  // The creation total includes both TTLs. Without a split, assume the default 5m.
  const longWrites = cache.cache_creation_1h_input_tokens ?? 0;
  const shortWrites = Math.max(0, (cache.cache_creation_input_tokens ?? 0) - longWrites);
  return (
    base +
    (cache.cache_read_input_tokens ?? 0) * price.cache_read_per_token +
    (shortWrites * 1.25 + longWrites * 2) * price.input_per_token
  );
}
