import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { EmbeddingProvider } from "../../server/kb/embeddings.js";
import { closeFTSStore, initFTSStore } from "../../server/kb/ftsStore.js";
import { closeVectorStore, initVectorStore } from "../../server/kb/vectorStore.js";
import { loadDataset, ndcgAt, recallAt, uniqueDocs } from "./dataset.js";
import { embedAll, evaluate, indexDataset, searcher } from "./evaluate.js";

const rel = (o: Record<string, number>) => new Map(Object.entries(o));

describe("metrics", () => {
  it("recall counts each relevant document once, within the cutoff", () => {
    expect(recallAt(2, ["a", "x", "b"], rel({ a: 1, b: 1 }))).toBe(0.5);
    expect(recallAt(3, ["a", "a", "b"], rel({ a: 1, b: 1 }))).toBe(1);
    expect(recallAt(3, [], rel({ a: 1 }))).toBe(0);
  });

  it("nDCG rewards rank and graded relevance", () => {
    expect(ndcgAt(10, ["a", "b"], rel({ a: 2, b: 1 }))).toBe(1);
    expect(ndcgAt(10, ["x", "a"], rel({ a: 1 }))).toBeCloseTo(1 / Math.log2(3));
    expect(ndcgAt(10, ["b", "a"], rel({ a: 2, b: 1 }))).toBeLessThan(1);
    expect(ndcgAt(10, ["x"], rel({}))).toBe(0);
  });

  it("ranks a document by its best chunk", () => {
    expect(uniqueDocs([{ source_file: "a" }, { source_file: "b" }, { source_file: "a" }])).toEqual([
      "a",
      "b",
    ]);
  });
});

describe("a small dataset", () => {
  let dir: string;

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "sos-retrieval-test-"));
    mkdirSync(path.join(dir, "qrels"));
    const lines = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join("\n");
    writeFileSync(
      path.join(dir, "corpus.jsonl"),
      lines([
        { _id: "d1", title: "Leases", text: "Workers renew a lease while they run." },
        { _id: "d2", title: "", text: "Bananas ripen faster in paper bags." },
        { _id: "d3", title: "Worktrees", text: "Each job gets its own worktree." },
      ]),
    );
    writeFileSync(
      path.join(dir, "queries.jsonl"),
      lines([
        { _id: "q1", text: "lease renewal workers" },
        { _id: "q2", text: "worktree job" },
        { _id: "unjudged", text: "nothing" },
      ]),
    );
    writeFileSync(
      path.join(dir, "qrels", "test.tsv"),
      "query-id\tcorpus-id\tscore\nq1\td1\t1\nq2\td3\t1\nq2\td2\t0\n",
    );
    await initVectorStore(path.join(dir, "vectors"));
    initFTSStore(path.join(dir, "fts"));
  });

  afterAll(async () => {
    closeFTSStore();
    await closeVectorStore();
    rmSync(dir, { recursive: true, force: true });
  });

  it("loads judged queries only, and treats a zero score as not relevant", () => {
    const data = loadDataset(dir);
    expect(data.docs[0]).toEqual({
      id: "d1",
      text: "Leases\nWorkers renew a lease while they run.",
    });
    expect(data.queries.map((q) => q.id)).toEqual(["q1", "q2"]);
    expect([...data.queries[1].relevant.keys()]).toEqual(["d3"]);
  });

  it("scores keyword, vector and hybrid search", async () => {
    const data = loadDataset(dir);
    // Stand-in embeddings: one dimension per topic.
    const embeddings: EmbeddingProvider = {
      dimensions: 3,
      modelName: "fake",
      embed: async (texts) =>
        texts.map((t) => [/lease/i, /banana/i, /worktree/i].map((re) => (re.test(t) ? 1 : 0.01))),
    };
    await indexDataset("eval-test", data, embeddings);
    const vectors = await embedAll(
      embeddings,
      data.queries.map((q) => q.text),
    );
    for (const method of ["keyword", "vector", "hybrid"] as const) {
      const score = await evaluate(method, data, searcher(method, "eval-test", vectors));
      expect(score, method).toMatchObject({ method, recall: 1, errors: 0 });
      expect(score.ndcg, method).toBe(1);
    }
  });

  it("counts a failing query as finding nothing, and adds up costs", async () => {
    const data = loadDataset(dir);
    const score = await evaluate("x", data, async (_q, i) => {
      if (i === 0) throw new Error("boom");
      return { ranked: ["d3"], costUsd: 0.25 };
    });
    expect(score).toMatchObject({
      recall: 0.5,
      ndcg: 0.5,
      errors: 1,
      costUsd: 0.25,
      firstError: "boom",
    });
  });
});
