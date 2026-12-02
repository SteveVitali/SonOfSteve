/** BEIR-format datasets and ranking metrics. */
import { readFileSync } from "node:fs";
import path from "node:path";

export interface Doc {
  id: string;
  text: string;
}

export interface Query {
  id: string;
  text: string;
  /** Relevance by document ID (> 0 = relevant). */
  relevant: Map<string, number>;
}

export interface Dataset {
  docs: Doc[];
  queries: Query[];
}

function readJsonl(file: string): Record<string, unknown>[] {
  return readFileSync(file, "utf-8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

/** Load `corpus.jsonl`, `queries.jsonl` and `qrels/<split>.tsv`. Queries with no relevant document are dropped. */
export function loadDataset(dir: string, split = "test"): Dataset {
  const docs = readJsonl(path.join(dir, "corpus.jsonl")).map((d) => ({
    id: String(d._id),
    text: [d.title, d.text].filter(Boolean).join("\n"),
  }));
  const relevant = new Map<string, Map<string, number>>();
  const rows = readFileSync(path.join(dir, "qrels", `${split}.tsv`), "utf-8").split("\n");
  for (const row of rows.slice(1)) {
    const [query, doc, score] = row.trim().split("\t");
    if (!query || !doc || !(Number(score) > 0)) continue;
    const judged = relevant.get(query) ?? new Map<string, number>();
    judged.set(doc, Number(score));
    relevant.set(query, judged);
  }
  const queries = readJsonl(path.join(dir, "queries.jsonl")).flatMap((q) => {
    const judged = relevant.get(String(q._id));
    return judged ? [{ id: String(q._id), text: String(q.text), relevant: judged }] : [];
  });
  return { docs, queries };
}

/** Share of the relevant documents found in the first k results. */
export function recallAt(k: number, ranked: string[], relevant: Map<string, number>): number {
  const found = new Set(ranked.slice(0, k).filter((id) => relevant.has(id)));
  return relevant.size === 0 ? 0 : found.size / relevant.size;
}

/** Normalized discounted cumulative gain over the first k results. */
export function ndcgAt(k: number, ranked: string[], relevant: Map<string, number>): number {
  const dcg = (gains: number[]) => gains.reduce((sum, g, i) => sum + g / Math.log2(i + 2), 0);
  const ideal = dcg([...relevant.values()].sort((a, b) => b - a).slice(0, k));
  return ideal === 0 ? 0 : dcg(ranked.slice(0, k).map((id) => relevant.get(id) ?? 0)) / ideal;
}

/** Document IDs in rank order, each once. */
export function uniqueDocs(results: { source_file: string }[]): string[] {
  return [...new Set(results.map((r) => r.source_file))];
}
