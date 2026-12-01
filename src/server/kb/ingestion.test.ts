import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ArchiveRejectedError,
  type IngestionResult,
  ingestFiles,
  normalizeArchiveEntryPath,
  removeStagedFiles,
} from "./ingestion.js";
import type { KBIngestLimits } from "./limits.js";
import { buildPdf, buildTar } from "./testFixtures.js";

const CHUNK_OPTIONS = { chunkSize: 512, chunkOverlap: 0 };

const LIMITS: KBIngestLimits = {
  maxUploadBytes: 10 * 1024 * 1024,
  maxFilesPerUpload: 10,
  maxExtractedBytes: 1024 * 1024,
  maxArchiveEntries: 100,
};

let root: string;
let stageDir: string;
let workDir: string;
let outsideDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "kb-ingestion-test-"));
  stageDir = join(root, "staged");
  workDir = join(root, "work");
  outsideDir = join(root, "outside");
  for (const dir of [stageDir, workDir, outsideDir]) mkdirSync(dir);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Write bytes to a staged path whose name carries no extension (like multer's). */
function stage(bytes: Buffer | string): string {
  const path = join(stageDir, `upload-${Math.random().toString(16).slice(2)}`);
  writeFileSync(path, bytes);
  return path;
}

async function ingestOne(
  filename: string,
  bytes: Buffer | string,
  limits: KBIngestLimits = LIMITS,
): Promise<IngestionResult> {
  return ingestFiles([{ filename, path: stage(bytes) }], CHUNK_OPTIONS, { limits, workDir });
}

function allContent(result: IngestionResult): string {
  return result.files.flatMap((f) => f.chunks.map((c) => c.content)).join("\n");
}

function expectWorkDirEmpty(): void {
  expect(readdirSync(workDir)).toEqual([]);
}

describe("ingestFiles — PDF", () => {
  it("extracts text per page with the pdf-parse v2 PDFParse API", async () => {
    const pdf = buildPdf(["Alpha page mentions quokka", "Bravo page mentions narwhal"]);

    const result = await ingestOne("reports/animals.pdf", pdf);

    expect(result.errors).toEqual([]);
    expect(result.files).toHaveLength(1);
    const [file] = result.files;
    expect(file.name).toBe("reports/animals.pdf");
    expect(file.sizeBytes).toBe(pdf.length);

    const page1 = file.chunks.find((c) => c.content.includes("quokka"));
    const page2 = file.chunks.find((c) => c.content.includes("narwhal"));
    expect(page1?.metadata.page).toBe(1);
    expect(page2?.metadata.page).toBe(2);
    expect(page1?.metadata.file_path).toBe("reports/animals.pdf");
    expect(page1?.metadata.parent_dir).toBe("reports");
  });

  it("skips a PDF that has no text layer instead of storing an empty document", async () => {
    const result = await ingestOne("scan.pdf", buildPdf([""]));

    expect(result.files).toEqual([]);
    expect(result.skipped).toEqual(["scan.pdf"]);
    expect(result.errors).toEqual([]);
  });

  it("reports a corrupt PDF as an error", async () => {
    const result = await ingestOne("broken.pdf", "%PDF-1.4\nthis is not really a pdf");

    expect(result.files).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].file).toBe("broken.pdf");
    expect(result.errors[0].error).toMatch(/^PDF extraction failed/);
  });
});

describe("ingestFiles — plain files", () => {
  it("selects the parser from the logical name, not the extension-less staged path", async () => {
    const result = await ingestOne("docs/guide.md", "# Guide\n\nHello from the guide.");

    expect(result.files).toHaveLength(1);
    expect(result.files[0].chunks[0].metadata).toMatchObject({
      section: "Guide",
      file_path: "docs/guide.md",
      parent_dir: "docs",
    });
  });

  it("skips binary files with unknown extensions", async () => {
    const result = await ingestOne("blob.bin", Buffer.from([0x00, 0x01, 0x02, 0x03]));

    expect(result.files).toEqual([]);
    expect(result.skipped).toEqual(["blob.bin"]);
  });

  it("does not delete the caller's staged file", async () => {
    const path = stage("some text");
    await ingestFiles([{ filename: "a.txt", path }], CHUNK_OPTIONS, { limits: LIMITS, workDir });
    expect(existsSync(path)).toBe(true);

    await removeStagedFiles([{ path }, { path: join(stageDir, "missing") }]);
    expect(existsSync(path)).toBe(false);
  });
});

describe("ingestFiles — zip archives", () => {
  function makeZip(entries: Array<{ name: string; content: string; attr?: number }>): Buffer {
    const zip = new AdmZip();
    for (const e of entries) {
      const entry = zip.addFile(e.name, Buffer.from(e.content));
      // addFile() forces the regular-file type bits, so set raw attributes after
      if (e.attr !== undefined) entry.attr = e.attr;
    }
    return zip.toBuffer();
  }

  it("extracts files, keeps the hierarchy, and cleans up the extraction dir", async () => {
    const zip = makeZip([
      { name: "docs/a.md", content: "alpha content" },
      { name: "docs/sub/b.txt", content: "bravo content" },
    ]);

    const result = await ingestOne("bundle.zip", zip);

    expect(result.errors).toEqual([]);
    expect(result.files.map((f) => f.name).sort()).toEqual([
      "bundle.zip/docs/a.md",
      "bundle.zip/docs/sub/b.txt",
    ]);
    expect(result.files.find((f) => f.name.endsWith("b.txt"))?.filePath).toBe("docs/sub/b.txt");
    expectWorkDirEmpty();
  });

  it("rejects entries that traverse out of the extraction dir", async () => {
    // adm-zip normalizes names on add, so patch the stored bytes afterwards
    // (same length keeps every offset valid).
    const zip = makeZip([{ name: "xx/evil.txt", content: "owned" }]);
    const patched = Buffer.from(
      zip.toString("latin1").replaceAll("xx/evil.txt", "../evil.txt"),
      "latin1",
    );

    const result = await ingestOne("evil.zip", patched);

    expect(result.files).toEqual([]);
    expect(result.errors[0].error).toMatch(
      /Archive extraction failed: .*escapes the extraction directory/,
    );
    expect(existsSync(join(workDir, "evil.txt"))).toBe(false);
    expect(existsSync(join(root, "evil.txt"))).toBe(false);
    expectWorkDirEmpty();
  });

  it("rejects symbolic link entries", async () => {
    const symlinkAttr = (0o120777 << 16) >>> 0;
    const zip = makeZip([
      { name: "ok.txt", content: "fine" },
      { name: "link", content: "/etc/passwd", attr: symlinkAttr },
    ]);

    const result = await ingestOne("links.zip", zip);

    expect(result.files).toEqual([]);
    expect(result.errors[0].error).toMatch(/"link" is a symbolic link/);
    expectWorkDirEmpty();
  });

  it("enforces the archive entry limit", async () => {
    const zip = makeZip([
      { name: "1.txt", content: "one" },
      { name: "2.txt", content: "two" },
      { name: "3.txt", content: "three" },
    ]);

    const result = await ingestOne("many.zip", zip, { ...LIMITS, maxArchiveEntries: 2 });

    expect(result.files).toEqual([]);
    expect(result.errors[0].error).toMatch(
      /3 entries; the limit is 2 \(SOS_KB_MAX_ARCHIVE_ENTRIES\)/,
    );
  });

  it("enforces the extracted-size limit before decompressing (zip bomb)", async () => {
    const zip = makeZip([{ name: "bomb.txt", content: "a".repeat(200_000) }]);
    expect(zip.length).toBeLessThan(5_000); // highly compressible

    const result = await ingestOne("bomb.zip", zip, { ...LIMITS, maxExtractedBytes: 50_000 });

    expect(result.files).toEqual([]);
    expect(result.errors[0].error).toMatch(/extraction limit \(SOS_KB_MAX_EXTRACTED_MB\)/);
    expectWorkDirEmpty();
  });

  it("reports a corrupt zip as a clean error", async () => {
    const result = await ingestOne("corrupt.zip", "definitely not a zip");

    expect(result.files).toEqual([]);
    expect(result.errors[0].error).toMatch(/Archive extraction failed: Not a valid zip archive/);
    expectWorkDirEmpty();
  });
});

describe("ingestFiles — tar archives", () => {
  it("extracts a gzip-compressed tar and cleans up", async () => {
    const tgz = gzipSync(
      buildTar([
        { name: "docs/", type: "dir" },
        { name: "docs/a.md", content: "# A\n\nalpha tar content" },
        { name: "docs/b.txt", content: "bravo tar content" },
      ]),
    );

    const result = await ingestOne("bundle.tar.gz", tgz);

    expect(result.errors).toEqual([]);
    expect(result.files.map((f) => f.name).sort()).toEqual([
      "bundle.tar.gz/docs/a.md",
      "bundle.tar.gz/docs/b.txt",
    ]);
    expect(allContent(result)).toContain("bravo tar content");
    expectWorkDirEmpty();
  });

  it("extracts an uncompressed tar", async () => {
    const result = await ingestOne(
      "plain.tar",
      buildTar([{ name: "a.txt", content: "plain tar" }]),
    );

    expect(result.errors).toEqual([]);
    expect(allContent(result)).toContain("plain tar");
  });

  it.each([
    ["path traversal", { name: "../escape.txt", content: "x" }, /escapes the extraction directory/],
    ["absolute path", { name: "/tmp/abs.txt", content: "x" }, /has an absolute path/],
    [
      "symlink",
      { name: "link", type: "symlink" as const, linkname: "/etc/passwd" },
      /"link" is a symbolic link/,
    ],
    [
      "hard link",
      { name: "hard", type: "hardlink" as const, linkname: "ok.txt" },
      /"hard" is a hard link/,
    ],
  ])("rejects a tar containing a %s and extracts nothing", async (_label, bad, message) => {
    const tar = buildTar([{ name: "ok.txt", content: "fine" }, bad]);

    const result = await ingestOne("hostile.tar", tar);

    expect(result.files).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].error).toMatch(message);
    expect(existsSync(join(root, "escape.txt"))).toBe(false);
    expectWorkDirEmpty();
  });

  it("rejects a gzip bomb before extracting", async () => {
    const tgz = gzipSync(buildTar([{ name: "big.txt", content: "z".repeat(2_000_000) }]));
    expect(tgz.length).toBeLessThan(50_000);

    const result = await ingestOne("bomb.tgz", tgz, { ...LIMITS, maxExtractedBytes: 100_000 });

    expect(result.files).toEqual([]);
    expect(result.errors[0].error).toMatch(/extraction limit \(SOS_KB_MAX_EXTRACTED_MB\)/);
    expectWorkDirEmpty();
  });

  it("enforces the archive entry limit", async () => {
    const tar = buildTar([
      { name: "1.txt", content: "one" },
      { name: "2.txt", content: "two" },
      { name: "3.txt", content: "three" },
    ]);

    const result = await ingestOne("many.tar", tar, { ...LIMITS, maxArchiveEntries: 2 });

    expect(result.files).toEqual([]);
    expect(result.errors[0].error).toMatch(/the limit is 2 \(SOS_KB_MAX_ARCHIVE_ENTRIES\)/);
  });

  it("rejects compression formats it cannot measure (e.g. bzip2)", async () => {
    const result = await ingestOne("data.tar", Buffer.from("BZh91AY&SY not really bzip2"));

    expect(result.files).toEqual([]);
    expect(result.errors[0].error).toMatch(/Unsupported tar archive/);
    expectWorkDirEmpty();
  });
});

describe("normalizeArchiveEntryPath", () => {
  it("normalizes benign names", () => {
    expect(normalizeArchiveEntryPath("./docs//a.md")).toBe("docs/a.md");
    expect(normalizeArchiveEntryPath("docs/")).toBe("docs");
    expect(normalizeArchiveEntryPath("./")).toBe("");
  });

  it.each(["../x", "a/../../x", "/etc/passwd", "C:/Windows/x", "a\\..\\x", "nul\0byte"])(
    "rejects %j",
    (name) => {
      expect(() => normalizeArchiveEntryPath(name)).toThrow(ArchiveRejectedError);
    },
  );
});
