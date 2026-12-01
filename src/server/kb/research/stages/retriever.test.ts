import { describe, expect, it, vi } from "vitest";
import type { KBSearchResult, KnowledgeBase } from "../../../../shared/kbTypes.js";
import type { ExpandedQuery, ResearchConfig } from "../../../../shared/researchTypes.js";
import type { StepRecorder } from "../auditLog.js";

vi.mock("../../hybridSearch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hybridSearch.js")>()),
  hybridSearch: vi.fn(),
}));
vi.mock("../../kbRepo.js", () => ({ listEnabledKBsByScope: vi.fn() }));
vi.mock("../../kbService.js", () => ({ distanceToSimilarity: (d: number) => 1 / (1 + d) }));
vi.mock("../../vectorStore.js", () => ({ searchKBTable: vi.fn() }));

import { hybridSearch } from "../../hybridSearch.js";
import { listEnabledKBsByScope } from "../../kbRepo.js";
import { searchKBTable } from "../../vectorStore.js";
import { runRetriever } from "./retriever.js";

function hit(kbId: string, content: string, extra: Partial<KBSearchResult>): KBSearchResult {
  return {
    content,
    source_file: "f.md",
    kb_name: kbId,
    kb_id: kbId,
    score: 0,
    metadata: {},
    ...extra,
  };
}

const recorder = {
  recordInput: vi.fn(),
  recordOutput: vi.fn(),
  recordRetrieval: vi.fn(),
  finish: vi.fn(),
} as unknown as StepRecorder;

describe("runRetriever", () => {
  it("orders hybrid chunks from multiple KBs by RRF fusion score, not raw score", async () => {
    vi.mocked(listEnabledKBsByScope).mockResolvedValue([
      { kb_id: "kb-1", name: "kb-1" } as KnowledgeBase,
      { kb_id: "kb-2", name: "kb-2" } as KnowledgeBase,
    ]);
    vi.mocked(searchKBTable).mockResolvedValue([{ _distance: 0.1 } as never]); // probes pass
    vi.mocked(hybridSearch).mockImplementation(async (kbId: string) => ({
      results:
        kbId === "kb-1"
          ? [
              hit("kb-1", "keyword-only, big BM25", {
                score: 12.5,
                rrf_score: 1 / 61,
                retrieval_source: "keyword",
              }),
            ]
          : [
              hit("kb-2", "found by both", {
                score: 0.6,
                rrf_score: 1 / 61 + 1 / 62,
                retrieval_source: "both",
              }),
            ],
      stats: { vector_only: 0, keyword_only: 0, both: 0, total: 1 },
    }));

    const queries: ExpandedQuery[] = [
      { text: "q", vector: [0.1, 0.2], type: "original" } as ExpandedQuery,
    ];
    const config = { min_similarity_score: 0.3, max_chunks_per_query: 5 } as ResearchConfig;

    const { chunks } = await runRetriever(queries, ["chat"], config, recorder);

    expect(chunks.map((c) => c.content)).toEqual(["found by both", "keyword-only, big BM25"]);
  });
});
