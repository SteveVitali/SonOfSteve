/**
 * LLM prompt templates for the memory system.
 *
 * Each function accepts template variables and returns a MemoryPrompt: our fixed
 * instructions for the system message, and the interaction and memory text for
 * the user message, wrapped as untrusted data.
 * Uses simple string interpolation (no template engine).
 */

import type { InteractionEpisode, MemoryNote } from "../../shared/memoryTypes.js";
import { wrapUntrustedContext } from "../../shared/untrusted.js";

/**
 * A prompt split by trust. Bot replies can restate PR titles, KB documents or other
 * people's messages, and memories are distilled from them, so none of that text may
 * sit in the system message where it would carry the weight of our instructions.
 */
export interface MemoryPrompt {
  /** Instructions and output format only: no stored or third-party text. */
  system: string;
  /** The data to work on, inside a `<retrieved_context>` block. */
  user: string;
}

// The data blocks below always start with a fixed heading, so content that itself
// begins with `<retrieved_context>` can't make wrapUntrustedContext skip the block.
const CONVERSATION_SOURCE = "this conversation and earlier ones";
const EXTRACTION_SOURCE = "this conversation, earlier ones and stored memories";
const CURATION_SOURCE = "a fact extracted from a conversation and stored memories";
const MEMORY_SOURCE = "stored memories";
const REFLECTION_SOURCE = "past conversations and stored memories";

// ─── §8.1 Fact Extraction Prompt ─────────────────────────────────

export interface FactExtractionInput {
  user_message: string;
  routed_action: string;
  response_summary: string;
  prior_context?: string;
  max_facts: number;
}

export function buildFactExtractionPrompt(input: FactExtractionInput): MemoryPrompt {
  const priorSection = input.prior_context
    ? `\n## Recent conversation context\n${input.prior_context}\n`
    : "";

  const system = `You are a memory extraction system. Analyze the interaction in the user message and extract
important facts, preferences, corrections, or domain knowledge worth remembering.

## Instructions
Extract 0–${input.max_facts} distinct facts. For each:
- State as a clear, standalone statement
- Assign importance (0.0–1.0): chit-chat=0.1, preferences=0.5, corrections=0.8, critical knowledge=0.9
- Generate 2–5 keywords and 1–3 tags (lowercase_snake_case)

Return JSON: { "facts": [{ "content": "...", "importance": 0.6, "keywords": [...], "tags": [...] }] }
If nothing worth remembering: { "facts": [] }`;

  const data = `## Interaction
User: ${input.user_message}
Action taken: ${input.routed_action}
Response summary: ${input.response_summary}
${priorSection}`;

  return { system, user: wrapUntrustedContext(data, CONVERSATION_SOURCE) };
}

// ─── §8.2 Memory Curation Prompt ─────────────────────────────────

export interface MemoryCurationInput {
  new_fact_content: string;
  similar_memories: Array<{
    memory_id: string;
    content: string;
    created_at: string;
    importance: number;
  }>;
}

export function buildMemoryCurationPrompt(input: MemoryCurationInput): MemoryPrompt {
  const memoriesList =
    input.similar_memories.length > 0
      ? input.similar_memories
          .map(
            (m) =>
              `[${m.memory_id}] ${m.content} (learned: ${m.created_at}, importance: ${m.importance})`,
          )
          .join("\n")
      : "(none)";

  const system = `You are a memory curation system. A new fact has been extracted. Compare it against
the existing similar memories (both are in the user message) and decide the operation.

## Operations
- ADD: Genuinely new information.
- UPDATE <memory_id>: Refines or extends an existing memory. Provide updated content.
- DELETE <memory_id>: Contradicts/supersedes existing. Old memory will be invalidated.
- NOOP: Already known.

Return JSON: { "operation": "ADD"|"UPDATE"|"DELETE"|"NOOP", "target_memory_id": null|"<id>",
  "updated_content": null|"new content", "reason": "brief explanation" }`;

  const data = `## New fact
${input.new_fact_content}

## Existing similar memories
${memoriesList}`;

  return { system, user: wrapUntrustedContext(data, CURATION_SOURCE) };
}

// ─── §8.3 Combined Extraction + Curation Prompt (Batched) ────────

export interface BatchedExtractionInput {
  user_message: string;
  routed_action: string;
  response_summary: string;
  prior_context?: string;
  existing_memories: Array<{
    memory_id: string;
    content: string;
    importance: number;
  }>;
  max_facts: number;
}

export function buildBatchedExtractionPrompt(input: BatchedExtractionInput): MemoryPrompt {
  const priorSection = input.prior_context
    ? `\n## Recent conversation context\n${input.prior_context}\n`
    : "";

  const memoriesList =
    input.existing_memories.length > 0
      ? input.existing_memories
          .map((m) => `[${m.memory_id}] ${m.content} (importance: ${m.importance})`)
          .join("\n")
      : "(none)";

  const system = `You are a memory system. Analyze the interaction in the user message, extract facts, and for each,
compare against the existing memories listed there to decide the operation.

## Instructions
Extract 0–${input.max_facts} facts. For each, decide: ADD (new), UPDATE <id> (refine existing),
DELETE <id> (contradicts existing), or NOOP (already known).

Return JSON:
{ "operations": [{
    "content": "the fact",
    "importance": 0.6,
    "keywords": ["keyword1", "keyword2"],
    "tags": ["tag1"],
    "operation": "ADD"|"UPDATE"|"DELETE"|"NOOP",
    "target_memory_id": null|"<id>",
    "updated_content": null|"...",
    "reason": "..."
}]}`;

  const data = `## Interaction
User: ${input.user_message}
Action: ${input.routed_action}
Response: ${input.response_summary}
${priorSection}
## Existing memories (potentially related)
${memoriesList}`;

  return { system, user: wrapUntrustedContext(data, EXTRACTION_SOURCE) };
}

// ─── §8.4 Memory Evolution Prompt ────────────────────────────────

export interface MemoryEvolutionInput {
  new_memory_content: string;
  keywords: string[];
  tags: string[];
  neighbors: Array<{
    memory_id: string;
    content: string;
    context: string;
    keywords: string[];
  }>;
}

export function buildMemoryEvolutionPrompt(input: MemoryEvolutionInput): MemoryPrompt {
  const neighborsList = input.neighbors
    .map(
      (n) =>
        `[${n.memory_id}] ${n.content} | Context: ${n.context} | Keywords: ${n.keywords.join(", ")}`,
    )
    .join("\n");

  const system = `A memory was just created/updated. The user message holds it and its neighboring memories.
Determine if the neighbors should evolve.

For each neighbor: should a link be created? Should its context/keywords/tags update?

Return JSON: { "decisions": [{ "memory_id": "<id>", "create_link": true|false,
  "link_reason": "...", "update_context": null|"...",
  "update_keywords": null|["..."], "update_tags": null|["..."] }] }`;

  const data = `## New/Updated memory
${input.new_memory_content}
Keywords: ${input.keywords.join(", ")}, Tags: ${input.tags.join(", ")}

## Neighbors
${neighborsList}`;

  return { system, user: wrapUntrustedContext(data, MEMORY_SOURCE) };
}

// ─── §8.5 Reflection Prompt ─────────────────────────────────────

export interface ReflectionInput {
  cluster_size: number;
  topic_summary: string;
  episodes: Array<{
    timestamp: string;
    user_message: string;
    routed_action: string;
    signals_summary: string;
  }>;
  related_memories: Array<{
    memory_type: string;
    content: string;
  }>;
}

export function buildReflectionPrompt(input: ReflectionInput): MemoryPrompt {
  const episodesList = input.episodes
    .map(
      (ep) =>
        `- [${ep.timestamp}] User: ${ep.user_message} → ${ep.routed_action} | Signals: ${ep.signals_summary}`,
    )
    .join("\n");

  const memoriesList =
    input.related_memories.length > 0
      ? input.related_memories.map((m) => `- [${m.memory_type}] ${m.content}`).join("\n")
      : "(none)";

  const system = `Review the cluster of recent interactions in the user message, alongside the related existing
memories listed there. Identify patterns and higher-level insights.

Generate 1–3 reflections — higher-level insights, NOT restatements. Focus on:
- Patterns in what the user asks about
- What approaches work well vs. poorly
- Recurring themes or knowledge gaps

Return JSON: { "reflections": [{ "content": "...", "importance": 0.7,
  "keywords": ["..."], "tags": ["..."] }] }`;

  const data = `## Cluster (${input.cluster_size} episodes, topic: ${input.topic_summary})
${episodesList}

## Related existing memories
${memoriesList}`;

  return { system, user: wrapUntrustedContext(data, REFLECTION_SOURCE) };
}

// ─── §8.6 User Profile Synthesis Prompt ─────────────────────────

export interface ProfileSynthesisInput {
  memory_count: number;
  memories: Array<{
    memory_type: string;
    importance: number;
    content: string;
  }>;
}

export function buildProfileSynthesisPrompt(input: ProfileSynthesisInput): MemoryPrompt {
  const memoriesList = input.memories
    .map((m) => `- [${m.memory_type}, imp=${m.importance}] ${m.content}`)
    .join("\n");

  const system = `Synthesize a user profile from the accumulated memories in the user message.

Write a concise profile (200–400 words) covering: preferences, expertise areas,
common repos/projects, interaction patterns, notable corrections.
Write in third person. Be factual — do not speculate.`;

  const data = `## Active memories (${input.memory_count} total)
${memoriesList}`;

  return { system, user: wrapUntrustedContext(data, MEMORY_SOURCE) };
}

// ─── Helpers ─────────────────────────────────────────────────────

/**
 * Format prior episodes as conversation context for extraction prompts.
 */
export function formatPriorEpisodes(episodes: InteractionEpisode[]): string {
  if (episodes.length === 0) return "";
  return episodes
    .map(
      (ep) =>
        `- [${ep.timestamp.toISOString()}] User: ${ep.user_message.slice(0, 200)} → ${ep.routed_action}: ${ep.response_summary.slice(0, 200)}`,
    )
    .join("\n");
}

/**
 * Format memory notes for inclusion in prompts.
 */
export function formatMemoriesForPrompt(
  memories: MemoryNote[],
): Array<{ memory_id: string; content: string; importance: number }> {
  return memories.map((m) => ({
    memory_id: m.memory_id,
    content: m.content,
    importance: m.importance,
  }));
}
