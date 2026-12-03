/** Index a dataset and measure how well each search method finds the relevant documents. */
import type { EmbeddingProvider } from "../../server/kb/embeddings.js";
import { addToFTSIndex, searchFTS } from "../../server/kb/ftsStore.js";
import { hybridSearch } from "../../server/kb/hybridSearch.js";
import { createKBTable, searchKBTable, type VectorRecord } from "../../server/kb/vectorStore.js";
import { type Dataset, ndcgAt, recallAt, uniqueDocs } from "./dataset.js";

export const SEARCH_METHODS = ["keyword", "vector", "hybrid"] as const;
export const RESEARCH_METHODS = ["simple", "deep", "agent"] as const;
export type SearchMethod = (typeof SEARCH_METHODS)[number];
export type ResearchMethod = (typeof RESEARCH_METHODS)[number];

export const K = 10;
/** Texts per embedding request. */
const BATCH = 256;

export interface Score {
  method: string;
  recall: number;
  ndcg: number;
  medianMs: number;
  /** LLM cost, where the method calls one and its price is known. */
  costUsd?: number;
  errors: number;
  /** The first error's message, so a broken run is easy to tell from a bad score. */
  firstError?: string;
}

export async function embedAll(
  embeddings: EmbeddingProvider,
  texts: string[],
): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH)
    out.push(...(await embeddings.embed(texts.slice(i, i + BATCH))));
  return out;
}

/** One chunk per document, so this measures search, not chunking. */
export async function indexDataset(
  kbId: string,
  data: Dataset,
  embeddings: EmbeddingProvider | null,
): Promise<void> {
  addToFTSIndex(
    kbId,
    data.docs.map((d) => ({ chunk_id: d.id, kb_id: kbId, source_file: d.id, content: d.text })),
  );
  if (!embeddings) return;
  const vectors = await embedAll(
    embeddings,
    data.docs.map((d) => d.text),
  );
  const created_at = new Date().toISOString();
  const records: VectorRecord[] = data.docs.map((d, i) => ({
    id: d.id,
    kb_id: kbId,
    source_file: d.id,
    content: d.text,
    vector: vectors[i],
    section: "",
    page: 0,
    file_path: "",
    parent_dir: "",
    created_at,
    level: 0,
    children_ids: "[]",
  }));
  await createKBTable(kbId, records);
}

/** Run every query through `search`, which returns document IDs in rank order. */
export async function evaluate(
  method: string,
  data: Dataset,
  search: (query: string, index: number) => Promise<{ ranked: string[]; costUsd?: number }>,
): Promise<Score> {
  let recall = 0;
  let ndcg = 0;
  let cost: number | undefined;
  let errors = 0;
  let firstError: string | undefined;
  const times: number[] = [];
  for (const [i, q] of data.queries.entries()) {
    const start = performance.now();
    try {
      const { ranked, costUsd } = await search(q.text, i);
      recall += recallAt(K, ranked, q.relevant);
      ndcg += ndcgAt(K, ranked, q.relevant);
      if (costUsd !== undefined) cost = (cost ?? 0) + costUsd;
    } catch (err: unknown) {
      errors++; // counts as finding nothing
      firstError ??= (err as Error).message?.split("\n")[0].slice(0, 200) ?? String(err);
    }
    times.push(performance.now() - start);
  }
  const n = Math.max(1, data.queries.length);
  times.sort((a, b) => a - b);
  return {
    method,
    recall: recall / n,
    ndcg: ndcg / n,
    medianMs: times[Math.floor(times.length / 2)] ?? 0,
    costUsd: cost,
    errors,
    firstError,
  };
}

/** The search for a method that needs no LLM. Query vectors are made beforehand, so they aren't timed. */
export function searcher(method: SearchMethod, kbId: string, queryVectors: number[][]) {
  return async (query: string, i: number): Promise<{ ranked: string[] }> => {
    if (method === "keyword") return { ranked: uniqueDocs(searchFTS(kbId, query, K)) };
    if (method === "vector")
      return { ranked: uniqueDocs(await searchKBTable(kbId, queryVectors[i], K)) };
    return { ranked: uniqueDocs((await hybridSearch(kbId, queryVectors[i], query, K)).results) };
  };
}
