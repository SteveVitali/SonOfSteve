import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KBSearchResult } from "../../shared/kbTypes.js";
import type { MemorySearchResult } from "../../shared/memoryTypes.js";
import type { ResearchResult } from "../../shared/researchTypes.js";

vi.mock("../../shared/capabilities.js", () => ({
  getCapabilities: () => ({
    knowledge: { enabled: true },
    research: { enabled: true },
    memory: { enabled: true },
    images: { enabled: true },
  }),
}));
vi.mock("../kb/kbService.js", () => ({
  searchKnowledgeBases: vi.fn(),
  researchKnowledgeBases: vi.fn(),
}));
vi.mock("../memory/memorySearch.js", () => ({ searchMemories: vi.fn() }));
vi.mock("../memory/contextBuilder.js", () => ({ buildUserContext: vi.fn() }));
vi.mock("../memory/memoryService.js", () => ({ getActiveMemoryConfig: vi.fn() }));
vi.mock("./contextReranker.js", () => ({
  shouldRunReranker: vi.fn(),
  rerankAndEvaluate: vi.fn(),
}));

import { researchKnowledgeBases, searchKnowledgeBases } from "../kb/kbService.js";
import { buildUserContext } from "../memory/contextBuilder.js";
import { loadMemoryConfig } from "../memory/memoryConfig.js";
import { searchMemories } from "../memory/memorySearch.js";
import { getActiveMemoryConfig } from "../memory/memoryService.js";
import { assembleContext } from "./contextAssembler.js";
import { rerankAndEvaluate, shouldRunReranker } from "./contextReranker.js";

const kbResult: KBSearchResult = {
  content: "The auth module issues JWTs",
  source_file: "auth.md",
  kb_name: "Design Docs",
  kb_id: "kb-1",
  score: 0.85,
  metadata: {},
};

const now = new Date();
const memoryResult: MemorySearchResult = {
  memory: {
    memory_id: "mem-1",
    owner: "U1",
    memory_type: "fact",
    content: "The user rotates JWT keys weekly",
    context: "",
    keywords: [],
    tags: [],
    source_episodes: ["ep-1"],
    source_type: "slack",
    created_at: now,
    updated_at: now,
    valid_from: now,
    linked_memory_ids: [],
    link_reasons: [],
    access_count: 0,
    importance: 0.5,
    confidence: 0.8,
    embedding_text: "The user rotates JWT keys weekly",
  },
  score: 0.7,
  similarity_score: 0.8,
  recency_score: 0.9,
  importance_score: 0.5,
  access_score: 0,
};

const params = { query: "how does auth work", owner: "U1", scopes: ["chat" as const] };

beforeEach(() => {
  vi.mocked(searchKnowledgeBases).mockResolvedValue([kbResult]);
  vi.mocked(searchMemories).mockResolvedValue([memoryResult]);
  vi.mocked(buildUserContext).mockResolvedValue("<retrieved_context>profile</retrieved_context>");
  vi.mocked(shouldRunReranker).mockReturnValue(false);
  vi.mocked(getActiveMemoryConfig).mockReturnValue(loadMemoryConfig());
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("assembleContext and the Memory → Config settings", () => {
  it("adds no memories and no profile when memory is switched off in the UI", async () => {
    // The env still says on: the UI switch has to win.
    vi.stubEnv("SOS_MEMORY_ENABLED", "true");
    vi.mocked(getActiveMemoryConfig).mockReturnValue(null);

    const result = await assembleContext(params);

    expect(searchMemories).not.toHaveBeenCalled();
    expect(buildUserContext).not.toHaveBeenCalled();
    expect(result.profile).toBe("");
    expect(result.metadata.memory_items_used).toBe(0);
    // KB context is unaffected.
    expect(result.metadata.kb_items_used).toBe(1);
  });

  it("searches memory with the settings saved in the UI", async () => {
    const uiConfig = { ...loadMemoryConfig(), retrieval_min_score: 0.9, weight_recency: 0.5 };
    vi.mocked(getActiveMemoryConfig).mockReturnValue(uiConfig);

    const result = await assembleContext(params);

    expect(searchMemories).toHaveBeenCalledWith(params.query, "U1", uiConfig, expect.anything());
    expect(buildUserContext).toHaveBeenCalledWith("U1");
    expect(result.profile).toContain("profile");
    expect(result.metadata.memory_items_used).toBe(1);
  });
});

describe("assembleContext deep escalation", () => {
  beforeEach(() => {
    vi.mocked(shouldRunReranker).mockReturnValue(true);
    vi.mocked(rerankAndEvaluate).mockImplementation(async (_query, items) => ({
      ranked_items: items,
      dropped_items: [],
      sufficiency: "insufficient",
      follow_up_queries: ["JWT key rotation"],
      reasoning: "",
    }));
    vi.mocked(researchKnowledgeBases).mockResolvedValue({
      chunks: [],
      session_id: "s1",
    } as unknown as ResearchResult);
  });

  it("treats SOS_CONTEXT_DEEP_ENABLED=false as a ceiling a caller can't lift", async () => {
    vi.stubEnv("SOS_CONTEXT_DEEP_ENABLED", "false");

    const result = await assembleContext({ ...params, allowDeepEscalation: true });

    expect(researchKnowledgeBases).not.toHaveBeenCalled();
    expect(result.was_deep).toBe(false);
  });

  it("escalates when the env and the caller both allow it", async () => {
    vi.stubEnv("SOS_CONTEXT_DEEP_ENABLED", "true");

    const result = await assembleContext({ ...params, allowDeepEscalation: true });

    expect(researchKnowledgeBases).toHaveBeenCalledOnce();
    expect(result.was_deep).toBe(true);
  });

  it("lets a caller turn escalation off", async () => {
    vi.stubEnv("SOS_CONTEXT_DEEP_ENABLED", "true");

    await assembleContext({ ...params, allowDeepEscalation: false });

    expect(researchKnowledgeBases).not.toHaveBeenCalled();
  });
});
