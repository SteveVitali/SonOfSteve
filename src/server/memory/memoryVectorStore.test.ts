import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MemoryVectorRecord } from "../../shared/memoryTypes.js";
import { distanceToSimilarity } from "./memoryUtils.js";
import {
  addToMemoryTable,
  closeMemoryVectorStore,
  countMemoryTableRows,
  initMemoryVectorStore,
  searchMemoryTable,
} from "./memoryVectorStore.js";

let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "mem-vector-test-"));
  await initMemoryVectorStore(dir);
});

afterAll(async () => {
  await closeMemoryVectorStore();
  rmSync(dir, { recursive: true, force: true });
});

function rec(id: string, vector: number[], content = id): MemoryVectorRecord {
  const now = new Date().toISOString();
  return {
    id,
    owner: "U1",
    content,
    memory_type: "fact",
    vector,
    tags: "[]",
    importance: 0.5,
    created_at: now,
    updated_at: now,
  };
}

describe("memory vector store", () => {
  it("upserts on id: re-embedding a memory never leaves a duplicate row", async () => {
    await addToMemoryTable("U1", [rec("m1", [1, 0, 0]), rec("m2", [0, 1, 0])]);
    await addToMemoryTable("U1", [rec("m1", [0.9, 0.1, 0], "edited")]);
    expect(await countMemoryTableRows("U1")).toBe(2);
    const [top] = await searchMemoryTable("U1", [0.9, 0.1, 0], 1);
    expect(top.id).toBe("m1");
    expect(top.content).toBe("edited");
  });

  it("searches by cosine similarity", async () => {
    const results = await searchMemoryTable("U1", [0, 5, 0], 2);
    expect(results[0].id).toBe("m2");
    expect(distanceToSimilarity(results[0]._distance)).toBeCloseTo(1, 5);
  });
});
