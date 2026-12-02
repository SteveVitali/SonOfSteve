/**
 * Which optional modules can run with the keys that are configured.
 *
 * The coding pipeline needs only an Anthropic key (or a gateway). Knowledge,
 * research, memory and image generation call OpenAI-compatible APIs, so they
 * stay off, with a reason to show, until a key for them is set.
 */
export interface Capability {
  enabled: boolean;
  /** Why it's off, for logs, API errors and the web UI. */
  reason?: string;
}

export type CapabilityName = "knowledge" | "research" | "memory" | "images";
export type Capabilities = Record<CapabilityName, Capability>;

const ON: Capability = { enabled: true };
const off = (reason: string): Capability => ({ enabled: false, reason });

export function getCapabilities(env: NodeJS.ProcessEnv = process.env): Capabilities {
  const embeddings = !!(env.SOS_EMBEDDING_API_KEY || env.OPENAI_API_KEY);
  const llm = !!(env.SOS_RESEARCH_LLM_API_KEY || env.OPENAI_API_KEY);
  const images = !!(env.SOS_IMAGE_API_KEY || env.OPENAI_API_KEY);

  const knowledge = embeddings
    ? ON
    : off("Knowledge bases need an embedding key: set OPENAI_API_KEY or SOS_EMBEDDING_API_KEY.");

  const needsBoth = (what: string): Capability =>
    embeddings && llm
      ? ON
      : off(
          `${what} needs embedding and LLM keys: set OPENAI_API_KEY, or SOS_EMBEDDING_API_KEY and SOS_RESEARCH_LLM_API_KEY.`,
        );

  return {
    knowledge,
    research: needsBoth("Research"),
    // Whether memory is switched on is separate (SOS_MEMORY_ENABLED, Memory → Config).
    memory: needsBoth("Memory"),
    images: images
      ? ON
      : off("Image generation needs a key: set OPENAI_API_KEY or SOS_IMAGE_API_KEY."),
  };
}
