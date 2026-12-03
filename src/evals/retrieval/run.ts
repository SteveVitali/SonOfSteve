/**
 * Retrieval eval: recall and nDCG of each search method on a labeled dataset.
 *
 *   npm run eval:retrieval -- --data path/to/scifact                     # estimate only
 *   npm run eval:retrieval -- --data path/to/scifact --methods keyword --run   # free
 *   npm run eval:retrieval -- --data path/to/scifact --run               # billed
 *
 * Uses a temporary index and an in-memory MongoDB; nothing existing is touched.
 */
import "dotenv/config";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { getEmbeddingProvider } from "../../server/kb/embeddings.js";
import { closeFTSStore, initFTSStore } from "../../server/kb/ftsStore.js";
import { createKnowledgeBase, researchKnowledgeBases } from "../../server/kb/kbService.js";
import { closeVectorStore, initVectorStore } from "../../server/kb/vectorStore.js";
import { getModelForRole } from "../../shared/modelConfig.js";
import { computeTokenCost } from "../../shared/modelPricing.js";
import { loadDataset, uniqueDocs } from "./dataset.js";
import {
  embedAll,
  evaluate,
  indexDataset,
  K,
  RESEARCH_METHODS,
  type ResearchMethod,
  type Score,
  SEARCH_METHODS,
  type SearchMethod,
  searcher,
} from "./evaluate.js";

const CHARS_PER_TOKEN = 4;
/** text-embedding-3-small, per token. */
const EMBEDDING_PRICE = 0.02 / 1e6;
/** Assumed LLM calls per query, and tokens per call. The run reports the real cost. */
const CALLS: Record<ResearchMethod, number> = { simple: 3, deep: 8, agent: 15 };
const IN_TOKENS = 3_000;
const OUT_TOKENS = 300;

const print = (line: string) => process.stdout.write(`${line}\n`);
const usd = (n: number) => `$${n.toFixed(n < 0.1 ? 4 : 2)}`;

async function main() {
  const { values } = parseArgs({
    options: {
      data: { type: "string" },
      split: { type: "string", default: "test" },
      methods: { type: "string", default: [...SEARCH_METHODS, ...RESEARCH_METHODS].join(",") },
      queries: { type: "string" },
      run: { type: "boolean", default: false },
    },
  });
  if (!values.data) throw new Error("--data <directory in BEIR format> is required");
  const methods = values.methods.split(",").map((m) => m.trim());
  const search = SEARCH_METHODS.filter((m) => methods.includes(m));
  const research = RESEARCH_METHODS.filter((m) => methods.includes(m));
  const unknown = methods.filter((m) => ![...search, ...research].some((x) => x === m));
  if (unknown.length > 0) throw new Error(`Unknown method: ${unknown.join(", ")}`);

  const data = loadDataset(values.data, values.split);
  if (values.queries) data.queries = data.queries.slice(0, Number.parseInt(values.queries, 10));
  const needsVectors = research.length > 0 || search.some((m: SearchMethod) => m !== "keyword");

  print(`${data.docs.length} documents, ${data.queries.length} queries, top ${K}\n`);
  let total = 0;
  if (needsVectors) {
    const chars = [...data.docs, ...data.queries].reduce((n, d) => n + d.text.length, 0);
    const cost = (chars / CHARS_PER_TOKEN) * EMBEDDING_PRICE;
    total += cost;
    print(
      `  embeddings (${getModelForRole("embedding")}, at text-embedding-3-small's price): ${usd(cost)}`,
    );
  }
  for (const m of research) {
    const calls = CALLS[m] * data.queries.length;
    const cost = computeTokenCost(
      getModelForRole("research"),
      calls * IN_TOKENS,
      calls * OUT_TOKENS,
    );
    total += cost ?? 0;
    print(`  ${m}: about ${calls} LLM calls, ${cost === null ? "price unknown" : usd(cost)}`);
  }
  print(`\nEstimated total: ${usd(total)}`);
  if (!values.run) {
    print("No API calls made. Add --run to run it.");
    return;
  }

  const dir = mkdtempSync(path.join(tmpdir(), "sos-retrieval-eval-"));
  let stopMongo: (() => Promise<unknown>) | undefined;
  try {
    await initVectorStore(path.join(dir, "vectors"));
    initFTSStore(path.join(dir, "fts"));
    const embeddings = needsVectors ? getEmbeddingProvider() : null;

    let kbId = "eval";
    if (research.length > 0) {
      // The research pipeline looks knowledge bases up in MongoDB.
      const { MongoMemoryServer } = await import("mongodb-memory-server");
      const { closeMongo, connectMongo } = await import("../../server/mongo.js");
      const mongo = await MongoMemoryServer.create();
      stopMongo = () => closeMongo().then(() => mongo.stop());
      await connectMongo(mongo.getUri(), "retrieval_eval");
      const kb = await createKnowledgeBase({
        name: "eval",
        description: "Retrieval eval corpus",
        owner: "owner",
        scopes: ["all"],
        max_chunks_per_query: K,
        min_similarity_score: 0,
      });
      kbId = kb.kb_id;
    }

    await indexDataset(kbId, data, embeddings);
    const queryVectors = embeddings
      ? await embedAll(
          embeddings,
          data.queries.map((q) => q.text),
        )
      : [];

    const scores: Score[] = [];
    for (const m of search) scores.push(await evaluate(m, data, searcher(m, kbId, queryVectors)));
    for (const strategy of research) {
      scores.push(
        await evaluate(strategy, data, async (query) => {
          const r = await researchKnowledgeBases({
            query,
            scopes: ["all"],
            strategy,
            owner: "owner",
          });
          return { ranked: uniqueDocs(r.chunks), costUsd: r.metrics.estimated_cost_usd };
        }),
      );
    }

    print(`\n| Method | Recall@${K} | nDCG@${K} | Median latency | LLM cost per query | Errors |`);
    print("|---|---|---|---|---|---|");
    for (const s of scores) {
      const cost = s.costUsd === undefined ? "" : usd(s.costUsd / data.queries.length);
      print(
        `| ${s.method} | ${s.recall.toFixed(3)} | ${s.ndcg.toFixed(3)} | ${s.medianMs.toFixed(0)} ms | ${cost} | ${s.errors} |`,
      );
    }
    for (const s of scores.filter((x) => x.firstError)) {
      print(
        `\n${s.method}: ${s.errors} failed queries count as finding nothing. First error: ${s.firstError}`,
      );
    }
  } finally {
    await stopMongo?.();
    closeFTSStore();
    await closeVectorStore();
    rmSync(dir, { recursive: true, force: true });
  }
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    process.stderr.write(`${(err as Error).message}\n`);
    process.exit(1);
  },
);
