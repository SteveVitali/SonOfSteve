import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import express, { type Request, type Response } from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StagedFile } from "./ingestion.js";
import type { KBIngestLimits } from "./limits.js";
import { folderUpload } from "./testFixtures.js";
import {
  createKBUploadMiddleware,
  sanitizeUploadName,
  stagedFilesFromRequest,
  sweepStaleStagedUploads,
} from "./uploadMiddleware.js";

const LIMITS: KBIngestLimits = {
  maxUploadBytes: 1024,
  maxFilesPerUpload: 2,
  maxExtractedBytes: 10_000,
  maxArchiveEntries: 10,
};

let stagingDir: string;
let received: StagedFile[];
let sawBuffer: boolean;

function makeApp() {
  const app = express();
  app.post(
    "/upload",
    createKBUploadMiddleware({ stagingDir, getLimits: () => LIMITS }),
    (req: Request, res: Response) => {
      received = stagedFilesFromRequest(req);
      const files = (req.files as Express.Multer.File[]) ?? [];
      sawBuffer = files.some((f) => f.buffer !== undefined);
      res.json({ ok: true });
    },
  );
  return app;
}

beforeEach(() => {
  stagingDir = join(mkdtempSync(join(tmpdir(), "kb-upload-test-")), "staging");
  received = [];
  sawBuffer = false;
});

afterEach(() => {
  rmSync(dirname(stagingDir), { recursive: true, force: true });
});

describe("createKBUploadMiddleware", () => {
  it("streams files to disk with random names and keeps the sanitized logical name", async () => {
    const res = await request(makeApp())
      .post("/upload")
      .attach("files", Buffer.from("hello world"), folderUpload("folder/sub/notes.md"))
      .attach("files", Buffer.from("second"), folderUpload("../../etc/passwd"));

    expect(res.status).toBe(200);
    expect(sawBuffer).toBe(false);
    expect(received.map((f) => f.filename)).toEqual(["folder/sub/notes.md", "etc/passwd"]);
    for (const file of received) {
      expect(dirname(file.path)).toBe(stagingDir);
      expect(file.path).not.toContain("notes.md");
      expect(file.path).not.toContain("passwd");
      expect(existsSync(file.path)).toBe(true);
    }
  });

  it("rejects an oversized file with 413 and removes the partial upload", async () => {
    const res = await request(makeApp())
      .post("/upload")
      .attach("files", Buffer.alloc(LIMITS.maxUploadBytes + 1, "a"), "big.txt");

    expect(res.status).toBe(413);
    expect(res.body.error).toMatch(
      /"big.txt" exceeds the .* per-file upload limit \(SOS_KB_MAX_UPLOAD_MB\)/,
    );
    expect(received).toEqual([]);
    expect(readdirSync(stagingDir)).toEqual([]);
  });

  it("rejects too many files with 400 and removes what was already staged", async () => {
    const res = await request(makeApp())
      .post("/upload")
      .attach("files", Buffer.from("1"), "1.txt")
      .attach("files", Buffer.from("2"), "2.txt")
      .attach("files", Buffer.from("3"), "3.txt");

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/limit is 2 \(SOS_KB_MAX_FILES_PER_UPLOAD\)/);
    expect(received).toEqual([]);
    expect(readdirSync(stagingDir)).toEqual([]);
  });

  it("rejects files sent under an unexpected field with 400", async () => {
    const res = await request(makeApp())
      .post("/upload")
      .attach("document", Buffer.from("x"), "x.txt");

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Unexpected file field "document"/);
  });
});

describe("sanitizeUploadName", () => {
  it.each([
    ["notes.md", "notes.md"],
    ["folder/sub/notes.md", "folder/sub/notes.md"],
    ["folder\\sub\\notes.md", "folder/sub/notes.md"],
    ["../../etc/passwd", "etc/passwd"],
    ["/abs/./path//x.md", "abs/path/x.md"],
    ["bad\u0000name\u001f.md", "badname.md"],
    ["..", "upload"],
    ["", "upload"],
  ])("%j -> %j", (raw, expected) => {
    expect(sanitizeUploadName(raw)).toBe(expected);
  });
});

describe("sweepStaleStagedUploads", () => {
  it("removes only files older than the cutoff", async () => {
    mkdirSync(stagingDir, { recursive: true });
    const oldFile = join(stagingDir, "old");
    const freshFile = join(stagingDir, "fresh");
    writeFileSync(oldFile, "x");
    writeFileSync(freshFile, "y");
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    utimesSync(oldFile, twoDaysAgo, twoDaysAgo);

    const removed = await sweepStaleStagedUploads(stagingDir);

    expect(removed).toBe(1);
    expect(existsSync(oldFile)).toBe(false);
    expect(existsSync(freshFile)).toBe(true);
  });

  it("tolerates a missing directory", async () => {
    expect(await sweepStaleStagedUploads(join(stagingDir, "nope"))).toBe(0);
  });
});
