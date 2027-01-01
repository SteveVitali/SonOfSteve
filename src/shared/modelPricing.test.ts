import { describe, expect, it } from "vitest";
import { computeTokenCost, normalizeModelId } from "./modelPricing.js";

const cost = (model: string) => computeTokenCost(model, 1_000_000, 1_000_000);

describe("computeTokenCost", () => {
  it("prices Claude cache hits by family and assumes short writes without a breakdown", () => {
    const cache = { cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000 };
    expect(computeTokenCost("claude-sonnet-4-6", 0, 0, cache)).toBeCloseTo(0.3 + 3.75);
    expect(computeTokenCost("anthropic/claude-sonnet-5.5", 0, 0, cache)).toBeCloseTo(0.1 + 2.5);
    expect(computeTokenCost("claude-fable-5-2", 0, 0, cache)).toBeCloseTo(0.2 + 10);
    expect(computeTokenCost("unknown", 0, 0, cache)).toBeNull();
  });

  it("prices current models", () => {
    expect(cost("claude-opus-5-5")).toBeCloseTo(24);
    expect(cost("claude-sonnet-5-5")).toBeCloseTo(12);
    expect(cost("claude-haiku-5-5")).toBeCloseTo(0.6);
    expect(cost("claude-fable-5-2")).toBeCloseTo(48);
    expect(cost("claude-opus-5")).toBeCloseTo(30);
  });

  it("never prices Opus 4.5+ at Opus 4 rates", () => {
    expect(cost("claude-opus-4-5-20251101")).toBeCloseTo(30);
    expect(cost("claude-opus-4-8")).toBeCloseTo(30);
    expect(cost("claude-opus-4-20250514")).toBeCloseTo(90);
  });

  it("normalizes provider spellings and dotted aliases", () => {
    expect(normalizeModelId("us.anthropic.claude-sonnet-4-5-20250929-v1:0")).toBe(
      "claude-sonnet-4-5-20250929",
    );
    expect(normalizeModelId("anthropic/claude-opus-4.5")).toBe("claude-opus-4-5");
    expect(normalizeModelId("claude-haiku-4-5@20251001")).toBe("claude-haiku-4-5");
    expect(cost("anthropic.claude-opus-5-5")).toBeCloseTo(24);
    expect(cost("claude-opus-4.5")).toBeCloseTo(30);
  });

  it("prices the default models of the OpenAI-compatible roles", () => {
    expect(cost("gpt-4.1-mini")).toBeCloseTo(2);
    expect(cost("gpt-4o-mini-2024-07-18")).toBeCloseTo(0.75);
    expect(cost("bedrock/amazon.nova-pro-v1:0")).toBeCloseTo(4);
  });

  it("returns null for unknown models", () => {
    expect(cost("gpt-99")).toBeNull();
    expect(cost("claude-unknown-9")).toBeNull();
  });
});
