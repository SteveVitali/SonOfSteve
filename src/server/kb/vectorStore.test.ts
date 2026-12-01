import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  closeVectorStore,
  countDocumentRows,
  countKBTableRows,
  initVectorStore,
  listDocumentChunks,
  replaceDocumentInKBTable,
  type VectorRecord,
} from "./vectorStore.js";

let storageDir: string;

beforeAll(async () => {
  storageDir = mkdtempSync(join(tmpdir(), "kb-vector-test-"));
  await initVectorStore(storageDir);
});

afterAll(async () => {
  await closeVectorStore();
  rmSync(storageDir, { recursive: true, force: true });
});

function record(kbId: string, id: string, sourceFile: string, content: string): VectorRecord {
  return {
    id,
    kb_id: kbId,
    source_file: sourceFile,
    content,
    vector: [0.1, 0.2, 0.3, 0.4],
    section: "",
    page: 0,
    file_path: sourceFile,
    parent_dir: "",
    created_at: new Date().toISOString(),
    level: 0,
    children_ids: "[]",
  };
}

describe("replaceDocumentInKBTable", () => {
  it("creates the table on first write", async () => {
    const kbId = "kb-create";
    await replaceDocumentInKBTable(kbId, "a.md", [
      record(kbId, "a1", "a.md", "first"),
      record(kbId, "a2", "a.md", "second"),
    ]);

    expect(await countKBTableRows(kbId)).toBe(2);
  });

  it("replaces a re-uploaded document's rows instead of appending, leaving other documents alone", async () => {
    const kbId = "kb-replace";
    await replaceDocumentInKBTable(kbId, "a.md", [
      record(kbId, "a1", "a.md", "old one"),
      record(kbId, "a2", "a.md", "old two"),
      record(kbId, "a3", "a.md", "old three"),
    ]);
    await replaceDocumentInKBTable(kbId, "b.md", [record(kbId, "b1", "b.md", "other doc")]);

    // Re-upload a.md with fresh ids and fewer chunks
    await replaceDocumentInKBTable(kbId, "a.md", [
      record(kbId, "a-new-1", "a.md", "new one"),
      record(kbId, "a-new-2", "a.md", "new two"),
    ]);

    expect(await countDocumentRows(kbId, "a.md")).toBe(2);
    expect(await countDocumentRows(kbId, "b.md")).toBe(1);
    const { chunks } = await listDocumentChunks(kbId, "a.md", 0, 10);
    expect(chunks.map((c) => c.content).sort()).toEqual(["new one", "new two"]);
  });

  it("is idempotent when the same records are written twice (upsert on id)", async () => {
    const kbId = "kb-idempotent";
    const records = [record(kbId, "x1", "x.md", "one"), record(kbId, "x2", "x.md", "two")];

    await replaceDocumentInKBTable(kbId, "x.md", records);
    await replaceDocumentInKBTable(kbId, "x.md", records);

    expect(await countKBTableRows(kbId)).toBe(2);
  });

  it("handles document names containing quotes", async () => {
    const kbId = "kb-quotes";
    const name = "it's a doc.md";
    await replaceDocumentInKBTable(kbId, name, [record(kbId, "q1", name, "v1")]);
    await replaceDocumentInKBTable(kbId, name, [record(kbId, "q2", name, "v2")]);

    expect(await countDocumentRows(kbId, name)).toBe(1);
  });

  it("clears the document when given no records", async () => {
    const kbId = "kb-clear";
    await replaceDocumentInKBTable(kbId, "a.md", [record(kbId, "c1", "a.md", "x")]);
    await replaceDocumentInKBTable(kbId, "b.md", [record(kbId, "c2", "b.md", "y")]);

    await replaceDocumentInKBTable(kbId, "a.md", []);

    expect(await countDocumentRows(kbId, "a.md")).toBe(0);
    expect(await countDocumentRows(kbId, "b.md")).toBe(1);
  });
});
