import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  closeVectorStore,
  initVectorStore,
  listKBRecordsAtLevel,
  replaceDocumentInKBTable,
  type VectorRecord,
} from "../vectorStore.js";

const statuses = new Map<string, unknown>();
vi.mock("./raptorRepo.js", () => ({
  getRaptorStatus: vi.fn(async (id: string) => statuses.get(id) ?? null),
  saveRaptorStatus: vi.fn(async (id: string, s: unknown) => void statuses.set(id, s)),
}));
vi.mock("./summarizer.js", () => ({
  summarizeCluster: vi.fn(async (chunks: Array<{ id: string }>) => `summary of ${chunks.length}`),
}));
vi.mock("../research/llmClient.js", () => ({ createResearchLLMClient: vi.fn(() => ({})) }));
const embed = vi.fn(async (texts: string[]) => texts.map(() => [0.5, 0.5, 0, 0]));
vi.mock("../embeddings.js", () => ({
  getEmbeddingProvider: () => ({ dimensions: 4, embed }),
}));

const { buildRaptorTree, discardRaptorSummaries, scheduleRaptorBuild } = await import(
  "./treeBuilder.js"
);
const { summarizeCluster } = await import("./summarizer.js");
const { createResearchLLMClient } = await import("../research/llmClient.js");

let dir: string;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "raptor-test-"));
  await initVectorStore(dir);
});
afterAll(async () => {
  await closeVectorStore();
  rmSync(dir, { recursive: true, force: true });
});

function chunk(i: number): VectorRecord {
  const angle = (i / 12) * Math.PI;
  return {
    id: `c${i}`,
    kb_id: "kb-raptor",
    source_file: "doc.md",
    content: `chunk ${i}`,
    vector: [Math.cos(angle), Math.sin(angle), 0, 0],
    section: "",
    page: 0,
    file_path: "doc.md",
    parent_dir: "",
    created_at: new Date().toISOString(),
    level: 0,
    children_ids: "[]",
  };
}

describe("buildRaptorTree on real LanceDB (cosine search)", () => {
  it("finds level-0 chunks via a filtered scan and reuses their stored vectors", async () => {
    await replaceDocumentInKBTable(
      "kb-raptor",
      "doc.md",
      Array.from({ length: 12 }, (_, i) => chunk(i)),
    );

    const level0 = await listKBRecordsAtLevel("kb-raptor", 0, 100);
    expect(level0).toHaveLength(12);
    expect(level0[0].vector).toHaveLength(4);

    embed.mockClear();
    const status = await buildRaptorTree("kb-raptor", 12);

    expect(status.built).toBe(true);
    expect(status.nodes_per_level[0]).toBe(12); // used to be 0 with a zero-vector cosine search
    expect(status.total_nodes).toBeGreaterThan(12);
    // Only the new summaries are embedded; level-0 chunks are not re-embedded.
    const embeddedTexts = embed.mock.calls.flatMap((c) => c[0]);
    expect(embeddedTexts.every((t) => t.startsWith("summary of"))).toBe(true);
  });
});

describe("RAPTOR rebuilds", () => {
  it("replaces the previous summary levels instead of accumulating them", async () => {
    statuses.clear();
    await buildRaptorTree("kb-raptor", 12);
    const firstLevel1 = await listKBRecordsAtLevel("kb-raptor", 1, 1000);
    statuses.clear();
    await buildRaptorTree("kb-raptor", 12);
    const secondLevel1 = await listKBRecordsAtLevel("kb-raptor", 1, 1000);

    expect(secondLevel1.length).toBe(firstLevel1.length);
    const firstIds = new Set(firstLevel1.map((r) => r.id));
    expect(secondLevel1.some((r) => firstIds.has(r.id))).toBe(false);
  });

  it("fails the build (and records the error) when summarization fails", async () => {
    statuses.clear();
    vi.mocked(summarizeCluster).mockRejectedValueOnce(new Error("rate limited"));
    await expect(buildRaptorTree("kb-raptor", 12)).rejects.toThrow("rate limited");
    expect(statuses.get("kb-raptor")).toMatchObject({
      building: false,
      error_message: "rate limited",
    });
  });

  it("summarizes with the raptorSummarization model unless the build names one", async () => {
    vi.stubEnv("SOS_RAPTOR_MODEL", "raptor-role-model");
    try {
      statuses.clear();
      await buildRaptorTree("kb-raptor", 12);
      expect(createResearchLLMClient).toHaveBeenLastCalledWith({ model: "raptor-role-model" });

      statuses.clear();
      await buildRaptorTree("kb-raptor", 12, { summary_model: "per-build-model" });
      expect(createResearchLLMClient).toHaveBeenLastCalledWith({ model: "per-build-model" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("discarding summaries removes every level above 0 and keeps the chunks", async () => {
    statuses.clear();
    await buildRaptorTree("kb-raptor", 12);
    expect((await listKBRecordsAtLevel("kb-raptor", 1, 1000)).length).toBeGreaterThan(0);

    await discardRaptorSummaries("kb-raptor");

    expect(await listKBRecordsAtLevel("kb-raptor", 1, 1000)).toHaveLength(0);
    expect(await listKBRecordsAtLevel("kb-raptor", 2, 1000)).toHaveLength(0);
    expect(await listKBRecordsAtLevel("kb-raptor", 0, 1000)).toHaveLength(12);
  });

  it("a build running when a document is removed stops without storing summaries", async () => {
    statuses.clear();
    // The removal lands while the build is summarizing chunks it already loaded.
    vi.mocked(summarizeCluster).mockImplementationOnce(async (chunks) => {
      await discardRaptorSummaries("kb-raptor");
      return `summary of ${chunks.length}`;
    });
    await expect(buildRaptorTree("kb-raptor", 12)).rejects.toThrow("removed");
    expect(await listKBRecordsAtLevel("kb-raptor", 1, 1000)).toHaveLength(0);
    expect(statuses.get("kb-raptor")).toMatchObject({ building: false });
  });

  it("summaries written just after a removal are deleted again", async () => {
    statuses.clear();
    // The removal lands after summarizing, while the level's summaries are embedded,
    // so its own delete runs before they are written.
    embed.mockImplementationOnce(async (texts: string[]) => {
      await discardRaptorSummaries("kb-raptor");
      return texts.map(() => [0.5, 0.5, 0, 0]);
    });
    await expect(buildRaptorTree("kb-raptor", 12)).rejects.toThrow("removed");
    expect(await listKBRecordsAtLevel("kb-raptor", 1, 1000)).toHaveLength(0);
  });

  it("debounces automatic rebuilds: a burst of uploads leads to one build", async () => {
    vi.useFakeTimers();
    try {
      // Never resolves: we only count how often a build would start.
      const getCount = vi.fn(() => new Promise<number>(() => {}));
      scheduleRaptorBuild("kb-debounce", getCount, 1000);
      vi.advanceTimersByTime(500);
      scheduleRaptorBuild("kb-debounce", getCount, 1000);
      vi.advanceTimersByTime(500);
      scheduleRaptorBuild("kb-debounce", getCount, 1000);
      expect(getCount).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1000);
      expect(getCount).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
