import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KnowledgeBase, UploadJob } from "../../shared/kbTypes.js";

vi.mock("./kbService.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./kbService.js")>()),
  getKnowledgeBase: vi.fn(),
  ingestIntoKBWithJob: vi.fn(),
}));

import type { StagedFile } from "./ingestion.js";
import { createKBWebRoutes } from "./kbRoutes.js";
import { getKnowledgeBase, ingestIntoKBWithJob } from "./kbService.js";
import { folderUpload } from "./testFixtures.js";

const mockGetKnowledgeBase = vi.mocked(getKnowledgeBase);
const mockIngest = vi.mocked(ingestIntoKBWithJob);

let stagingDir: string;
const savedEnv = { ...process.env };

function makeApp() {
  const app = express();
  app.use("/kb", createKBWebRoutes({ uploadStagingDir: stagingDir }));
  return app;
}

beforeEach(() => {
  // These routes need an embedding/LLM key; the calls themselves are mocked.
  process.env.OPENAI_API_KEY = "test-key";
  stagingDir = join(mkdtempSync(join(tmpdir(), "kb-routes-test-")), "staging");
  mockGetKnowledgeBase.mockResolvedValue({ kb_id: "kb-1" } as KnowledgeBase);
  mockIngest.mockResolvedValue({ job_id: "job-1", status: "processing" } as UploadJob);
});

afterEach(() => {
  process.env = { ...savedEnv };
  vi.clearAllMocks();
  rmSync(dirname(stagingDir), { recursive: true, force: true });
});

describe("POST /kb/:id/ingest", () => {
  it("stages uploads on disk and hands paths (not buffers) to the background job", async () => {
    const res = await request(makeApp())
      .post("/kb/kb-1/ingest")
      .attach("files", Buffer.from("# Notes\n\nhello"), folderUpload("docs/notes.md"));

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ job_id: "job-1", status: "processing" });
    expect(mockIngest).toHaveBeenCalledTimes(1);
    const [kbId, files] = mockIngest.mock.calls[0] as [string, StagedFile[]];
    expect(kbId).toBe("kb-1");
    expect(files).toHaveLength(1);
    expect(files[0].filename).toBe("docs/notes.md");
    expect(Object.keys(files[0]).sort()).toEqual(["filename", "path"]);
    expect(dirname(files[0].path)).toBe(stagingDir);
    // The job owns the staged file now; the route must not delete it
    expect(existsSync(files[0].path)).toBe(true);
  });

  it("returns 404 and deletes staged files when the KB does not exist", async () => {
    mockGetKnowledgeBase.mockResolvedValue(null);

    const res = await request(makeApp())
      .post("/kb/missing/ingest")
      .attach("files", Buffer.from("content"), "a.md");

    expect(res.status).toBe(404);
    expect(mockIngest).not.toHaveBeenCalled();
    expect(readdirSync(stagingDir)).toEqual([]);
  });

  it("returns 400 when no files are sent", async () => {
    const res = await request(makeApp()).post("/kb/kb-1/ingest").field("note", "no files");

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("No files provided");
  });

  it("returns 413 when a file exceeds SOS_KB_MAX_UPLOAD_MB", async () => {
    process.env.SOS_KB_MAX_UPLOAD_MB = "0.001"; // ~1 KB

    const res = await request(makeApp())
      .post("/kb/kb-1/ingest")
      .attach("files", Buffer.alloc(4096, "a"), "big.txt");

    expect(res.status).toBe(413);
    expect(res.body.error).toMatch(/SOS_KB_MAX_UPLOAD_MB/);
    expect(mockIngest).not.toHaveBeenCalled();
    expect(readdirSync(stagingDir)).toEqual([]);
  });

  it("returns 400 when more files than SOS_KB_MAX_FILES_PER_UPLOAD are sent", async () => {
    process.env.SOS_KB_MAX_FILES_PER_UPLOAD = "1";

    const res = await request(makeApp())
      .post("/kb/kb-1/ingest")
      .attach("files", Buffer.from("1"), "1.txt")
      .attach("files", Buffer.from("2"), "2.txt");

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/SOS_KB_MAX_FILES_PER_UPLOAD/);
    expect(mockIngest).not.toHaveBeenCalled();
    expect(readdirSync(stagingDir)).toEqual([]);
  });

  it("deletes staged files when creating the job fails before hand-off", async () => {
    mockGetKnowledgeBase.mockRejectedValue(new Error("mongo down"));

    const res = await request(makeApp())
      .post("/kb/kb-1/ingest")
      .attach("files", Buffer.from("content"), "a.md");

    expect(res.status).toBe(500);
    expect(readdirSync(stagingDir)).toEqual([]);
  });
});
