/**
 * Shared utility functions for the memory system.
 */

import type { MemoryNote } from "../../shared/memoryTypes.js";
import { getModelForRole } from "../../shared/modelConfig.js";
import { createResearchLLMClient, type LLMClient } from "../kb/research/llmClient.js";

/** Convert a LanceDB cosine distance to a 0-1 similarity score. */
export function distanceToSimilarity(distance: number): number {
  // Searches use cosine distance (1 - cosine similarity), so this is the
  // cosine similarity, clamped to [0, 1]. (With LanceDB's default L2 distance
  // and 1/(1+d), even unrelated text scored ~0.33 and passed every threshold.)
  return Math.min(1, Math.max(0, 1 - distance));
}

/**
 * Create an LLM client configured for the memory model role.
 */
export function createMemoryLLMClient(): LLMClient {
  return createResearchLLMClient({
    model: getModelForRole("memory"),
  });
}

/**
 * Build the combined embedding text for a memory note from its components.
 */
export function buildEmbeddingText(content: string, context: string, keywords: string[]): string {
  return `${content} ${context} ${keywords.join(" ")}`;
}
