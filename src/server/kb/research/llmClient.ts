/**
 * Lightweight LLM client for research pipeline reasoning calls.
 * Uses OpenAI-compatible chat completions API with JSON mode and tool-use support.
 */

import { v4 as uuidv4 } from "uuid";
import { createLogger } from "../../../shared/logger.js";
import { getModelForRole } from "../../../shared/modelConfig.js";
import { computeTokenCost } from "../../../shared/modelPricing.js";
import type { LLMCallRecord, ResearchStage } from "../../../shared/researchTypes.js";

const log = createLogger("server:kb:research:llm");

// ─── Config ─────────────────────────────────────────────────────

export interface LLMClientConfig {
  model: string;
  api_key: string;
  base_url: string;
  /**
   * Sent only when set. Newer Claude models reject sampling parameters, so
   * omitting it keeps Claude-backed gateways working.
   */
  temperature?: number;
  max_tokens: number;
}

export function loadResearchLLMConfig(): LLMClientConfig {
  return {
    model: getModelForRole("research"),
    api_key: process.env.SOS_RESEARCH_LLM_API_KEY || process.env.OPENAI_API_KEY || "",
    base_url: process.env.SOS_RESEARCH_LLM_BASE_URL || "https://api.openai.com/v1",
    temperature: process.env.SOS_RESEARCH_LLM_TEMPERATURE
      ? parseFloat(process.env.SOS_RESEARCH_LLM_TEMPERATURE)
      : undefined,
    max_tokens: parseInt(process.env.SOS_RESEARCH_LLM_MAX_TOKENS || "2048", 10),
  };
}

// ─── Types ──────────────────────────────────────────────────────

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_call_id?: string;
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface LLMResponse {
  content: string;
  model: string;
  prompt_tokens: number;
  completion_tokens: number;
  duration_ms: number;
  cost_usd?: number;
  tool_calls: ToolCall[];
}

// ─── Client ─────────────────────────────────────────────────────

export interface LLMClient {
  chat(
    messages: ChatMessage[],
    options?: { json_mode?: boolean; max_tokens?: number },
  ): Promise<LLMResponse>;

  chatWithTools(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    options?: { max_tokens?: number },
  ): Promise<LLMResponse>;

  /** Build an LLMCallRecord from a response (for audit logging). */
  toAuditRecord(
    response: LLMResponse,
    stage: ResearchStage,
    purpose: string,
    inputPreview: string,
  ): LLMCallRecord;

  readonly config: LLMClientConfig;
}

export function createResearchLLMClient(overrides?: Partial<LLMClientConfig>): LLMClient {
  const cfg: LLMClientConfig = { ...loadResearchLLMConfig(), ...overrides };

  if (!cfg.api_key) {
    throw new Error(
      "Research LLM API key not configured. Set SOS_RESEARCH_LLM_API_KEY or OPENAI_API_KEY.",
    );
  }

  log.info("Research LLM client initialized", { model: cfg.model, base_url: cfg.base_url });

  async function doChat(
    messages: ChatMessage[],
    options?: {
      json_mode?: boolean;
      max_tokens?: number;
      tools?: ToolDefinition[];
    },
  ): Promise<LLMResponse> {
    const start = Date.now();

    const body: Record<string, unknown> = {
      model: cfg.model,
      messages,
      max_tokens: options?.max_tokens ?? cfg.max_tokens,
    };
    if (cfg.temperature !== undefined) body.temperature = cfg.temperature;

    if (options?.json_mode) {
      body.response_format = { type: "json_object" };
    }

    if (options?.tools && options.tools.length > 0) {
      body.tools = options.tools;
    }

    const res = await fetch(`${cfg.base_url}/chat/completions`, {
      method: "POST",
      signal: AbortSignal.timeout(120_000),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.api_key}`,
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Research LLM API error ${res.status}: ${errText}`);
    }

    const data = (await res.json()) as {
      choices: Array<{
        message: {
          content?: string;
          tool_calls?: ToolCall[];
        };
      }>;
      model: string;
      usage?: { prompt_tokens: number; completion_tokens: number };
    };

    const choice = data.choices[0];
    const content = choice?.message?.content || "";
    const toolCalls = choice?.message?.tool_calls || [];
    const promptTokens = data.usage?.prompt_tokens ?? 0;
    const completionTokens = data.usage?.completion_tokens ?? 0;
    const duration_ms = Date.now() - start;

    log.info("Research LLM call complete", {
      model: data.model,
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      duration_ms,
      has_tools: toolCalls.length > 0,
    });

    return {
      content,
      model: data.model || cfg.model,
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      duration_ms,
      cost_usd: computeTokenCost(cfg.model, promptTokens, completionTokens) ?? undefined,
      tool_calls: toolCalls,
    };
  }

  return {
    config: cfg,

    async chat(messages, options) {
      return doChat(messages, { json_mode: options?.json_mode, max_tokens: options?.max_tokens });
    },

    async chatWithTools(messages, tools, options) {
      return doChat(messages, { tools, max_tokens: options?.max_tokens });
    },

    toAuditRecord(response, stage, purpose, inputPreview): LLMCallRecord {
      return {
        call_id: uuidv4(),
        stage,
        purpose,
        model: response.model,
        prompt_tokens: response.prompt_tokens,
        completion_tokens: response.completion_tokens,
        cost_usd: response.cost_usd,
        duration_ms: response.duration_ms,
        input_preview: inputPreview.slice(0, 500),
        output_preview: response.content.slice(0, 500),
      };
    },
  };
}

// ─── Singleton ──────────────────────────────────────────────────

let cachedClient: LLMClient | null = null;

export function getResearchLLMClient(): LLMClient {
  // The research model can change while the server runs (the Models page saves
  // model-config.yaml, which is also watched for edits), so rebuild the client
  // when it no longer matches rather than keeping the first model until restart.
  const model = getModelForRole("research");
  if (!cachedClient || cachedClient.config.model !== model) {
    cachedClient = createResearchLLMClient({ model });
  }
  return cachedClient;
}

export function _resetResearchLLMClient(): void {
  cachedClient = null;
}
