/**
 * End-to-end ingestion tests with real storage: LanceDB (temp dir), SQLite
 * FTS5 (temp dir) and MongoDB (mongodb-memory-server). Only the embedding
 * provider and the RAPTOR auto-build are stubbed.
 */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import AdmZip from "adm-zip";
import { type Db, MongoClient } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { UploadJob } from "../../shared/kbTypes.js";
import { _setTestDb } from "../mongo.js";

vi.mock("./embeddings.js", () => ({
  getEmbeddingProvider: () => ({
    modelName: "fake-embedder",
    dimensions: 4,
    embed: async (texts: string[]) => texts.map((t) => [t.length % 7, t.length % 5, 1, 0.5]),
  }),
}));

vi.mock("./raptor/treeBuilder.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./raptor/treeBuilder.js")>()),
  buildRaptorTree: vi.fn().mockResolvedValue(undefined),
  scheduleRaptorBuild: vi.fn(),
}));

import { closeFTSStore, initFTSStore, searchFTS } from "./ftsStore.js";
import type { StagedFile } from "./ingestion.js";
import { ensureKBDocumentIndexes, ensureKBIndexes, findKB, listDocuments } from "./kbRepo.js";
import { createKnowledgeBase, ingestIntoKBWithJob, removeDocument } from "./kbService.js";
import { scheduleRaptorBuild } from "./raptor/treeBuilder.js";
import { ensureUploadJobIndexes, getUploadJob } from "./uploadRepo.js";
import {
  addToKBTable,
  closeVectorStore,
  countDocumentRows,
  countKBTableRows,
  initVectorStore,
  listKBRecordsAtLevel,
  searchKBTable,
} from "./vectorStore.js";

let mongod: MongoMemoryServer;
let client: MongoClient;
let db: Db;
let storageDir: string;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  client = new MongoClient(mongod.getUri());
  await client.connect();
  db = client.db("test_kb_ingest");
  _setTestDb(db);
  await ensureKBIndexes();
  await ensureKBDocumentIndexes();
  await ensureUploadJobIndexes();

  storageDir = mkdtempSync(join(tmpdir(), "kb-ingest-e2e-"));
  await initVectorStore(join(storageDir, "lance"));
  initFTSStore(join(storageDir, "fts"));
});

afterAll(async () => {
  await closeVectorStore();
  closeFTSStore();
  await client.close();
  await mongod.stop();
  rmSync(storageDir, { recursive: true, force: true });
});

let stageCounter = 0;
function stage(filename: string, content: string | Buffer): StagedFile {
  const path = join(storageDir, `staged-${stageCounter++}`);
  writeFileSync(path, content);
  return { filename, path };
}

async function runJob(kbId: string, files: StagedFile[]): Promise<UploadJob> {
  const job = await ingestIntoKBWithJob(kbId, files);
  let finished: UploadJob | null = null;
  await vi.waitFor(
    async () => {
      finished = await getUploadJob(job.job_id);
      expect(finished?.status).toBe("completed");
    },
    { timeout: 15_000, interval: 50 },
  );
  return finished as unknown as UploadJob;
}

function sections(word: string, count: number): string {
  return Array.from(
    { length: count },
    (_, i) => `## Section ${i}\n\nParagraph ${i} talks about the ${word} at length.`,
  ).join("\n\n");
}

describe("re-uploading a document replaces it", () => {
  it("swaps chunks in LanceDB + FTS, keeps one Mongo record, and adjusts stats by the delta", async () => {
    const kb = await createKnowledgeBase({
      name: "Replace test",
      description: "",
      owner: "default",
      scopes: ["chat"],
      chunk_size: 64,
      chunk_overlap: 0,
    });

    const v1Content = sections("wombat", 4);
    const otherContent = sections("echidna", 2);
    const v1 = stage("notes/notes.md", v1Content);
    const other = stage("other.md", otherContent);
    await runJob(kb.kb_id, [v1, other]);

    const v1Chunks = await countDocumentRows(kb.kb_id, "notes/notes.md");
    const otherChunks = await countDocumentRows(kb.kb_id, "other.md");
    expect(v1Chunks).toBe(4);
    expect(otherChunks).toBe(2);

    // Staged uploads are deleted once the job has processed them
    expect(existsSync(v1.path)).toBe(false);
    expect(existsSync(other.path)).toBe(false);

    // Re-upload the same path with different, shorter content
    const v2Content = sections("platypus", 3);
    const v2 = stage("notes/notes.md", v2Content);
    const job = await runJob(kb.kb_id, [v2]);
    expect(job.summary).toMatchObject({ documents_added: 1, chunks_added: 3, errors: 0 });

    // Vector store: old chunks gone, no duplicates, other doc untouched
    expect(await countDocumentRows(kb.kb_id, "notes/notes.md")).toBe(3);
    expect(await countDocumentRows(kb.kb_id, "other.md")).toBe(otherChunks);
    expect(await countKBTableRows(kb.kb_id)).toBe(3 + otherChunks);

    // Keyword index: old text no longer matches, new text does
    expect(searchFTS(kb.kb_id, "wombat", 10)).toEqual([]);
    expect(searchFTS(kb.kb_id, "platypus", 10)).toHaveLength(3);
    expect(searchFTS(kb.kb_id, "echidna", 10)).toHaveLength(otherChunks);

    // Mongo metadata: one record per document, reflecting the new version
    const docs = await listDocuments(kb.kb_id);
    expect(docs.map((d) => d.name).sort()).toEqual(["notes/notes.md", "other.md"]);
    const notesDoc = docs.find((d) => d.name === "notes/notes.md");
    expect(notesDoc).toMatchObject({ chunk_count: 3, size_bytes: Buffer.byteLength(v2Content) });

    // KB stats: replaced, not accumulated
    const updated = await findKB(kb.kb_id);
    expect(updated).toMatchObject({
      document_count: 2,
      chunk_count: 3 + otherChunks,
      total_size_bytes: Buffer.byteLength(v2Content) + Buffer.byteLength(otherContent),
    });
  });

  it("re-uploading an archive replaces changed members and drops removed ones", async () => {
    const kb = await createKnowledgeBase({
      name: "Archive replace test",
      description: "",
      owner: "default",
      scopes: ["chat"],
      chunk_size: 64,
      chunk_overlap: 0,
    });
    const zip = (members: Record<string, string>) => {
      const archive = new AdmZip();
      for (const [name, content] of Object.entries(members)) {
        archive.addFile(name, Buffer.from(content));
      }
      return archive.toBuffer();
    };

    await runJob(kb.kb_id, [
      stage("bundle.zip", zip({ "a.md": "alpha koala", "b.md": "bravo kiwi" })),
    ]);
    expect((await listDocuments(kb.kb_id)).map((d) => d.name).sort()).toEqual([
      "bundle.zip/a.md",
      "bundle.zip/b.md",
    ]);

    await runJob(kb.kb_id, [
      stage("bundle.zip", zip({ "a.md": "alpha dingo", "c.md": "charlie emu" })),
    ]);

    expect((await listDocuments(kb.kb_id)).map((d) => d.name).sort()).toEqual([
      "bundle.zip/a.md",
      "bundle.zip/c.md",
    ]);
    expect(searchFTS(kb.kb_id, "koala", 10)).toEqual([]);
    expect(searchFTS(kb.kb_id, "kiwi", 10)).toEqual([]);
    expect(searchFTS(kb.kb_id, "dingo", 10)).toHaveLength(1);
    expect(await countKBTableRows(kb.kb_id)).toBe(2);
    expect(await findKB(kb.kb_id)).toMatchObject({ document_count: 2, chunk_count: 2 });

    // A re-upload that fails to extract must not wipe the previous version
    await runJob(kb.kb_id, [stage("bundle.zip", Buffer.from("not a zip"))]);
    expect((await listDocuments(kb.kb_id)).map((d) => d.name).sort()).toEqual([
      "bundle.zip/a.md",
      "bundle.zip/c.md",
    ]);
  });

  it("removes staged files when the KB does not exist", async () => {
    const orphan = stage("a.md", "content");

    await expect(ingestIntoKBWithJob("missing-kb", [orphan])).rejects.toThrow(/not found/);
    expect(existsSync(orphan.path)).toBe(false);
  });
});

describe("removing a document", () => {
  it("drops the KB's RAPTOR summaries at once and schedules a rebuild", async () => {
    const kb = await createKnowledgeBase({
      name: "Remove test",
      description: "",
      owner: "default",
      scopes: ["chat"],
      chunk_size: 64,
      chunk_overlap: 0,
    });
    await runJob(kb.kb_id, [
      stage("secret.md", sections("passphrase", 2)),
      stage("keep.md", sections("lyrebird", 2)),
    ]);
    // A summary that quotes the document, stored the way a RAPTOR build stores one.
    await addToKBTable(kb.kb_id, [
      {
        id: "summary-1",
        kb_id: kb.kb_id,
        source_file: "__raptor_L1__",
        content: "Summary: the passphrase is swordfish.",
        vector: [1, 1, 1, 0.5],
        section: "RAPTOR Level 1 Summary",
        page: 0,
        file_path: "",
        parent_dir: "",
        created_at: new Date().toISOString(),
        level: 1,
        children_ids: "[]",
      },
    ]);
    vi.mocked(scheduleRaptorBuild).mockClear();

    await expect(removeDocument(kb.kb_id, "secret.md")).resolves.toBe(true);

    // Gone from search now, not only after the rebuild.
    const hits = await searchKBTable(kb.kb_id, [1, 1, 1, 0.5], 100);
    expect(hits.some((h) => h.content.includes("swordfish"))).toBe(false);
    expect(await listKBRecordsAtLevel(kb.kb_id, 1, 100)).toEqual([]);
    expect(await countDocumentRows(kb.kb_id, "keep.md")).toBe(2);
    expect(scheduleRaptorBuild).toHaveBeenCalledWith(kb.kb_id, expect.any(Function));
  });
});
