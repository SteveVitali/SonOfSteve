/**
 * Generic file ingestion pipeline for knowledge bases.
 *
 * Handles:
 * - Plain text files (.txt, .md, .csv, .tsv, .json, .yaml, .yml, .xml, .html, .htm, .log, .rst, .tex, .py, .js, .ts, etc.)
 * - PDF files (.pdf) — text is extracted per page with pdf-parse v2 (`PDFParse`)
 * - Archives (.zip, .tar, .tar.gz, .tgz) — validated, extracted under size/entry
 *   limits (see limits.ts), and walked recursively
 * - Skips binary/unrecognized files with a warning
 *
 * Inputs are files that have already been staged on disk (see uploadMiddleware.ts).
 * Nothing here buffers whole uploads in memory, and archive tooling runs in child
 * processes via `execFile` (argument arrays, never a shell) so the event loop
 * stays responsive while a background upload job is extracting.
 */

import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { promisify } from "node:util";
import { createGunzip } from "node:zlib";
import AdmZip from "adm-zip";
import { createLogger } from "../../shared/logger.js";
import type { Chunk, ChunkOptions } from "./chunker.js";
import { chunkPdfPages, chunkText } from "./chunker.js";
import { formatMB, getKBIngestLimits, type KBIngestLimits } from "./limits.js";

const log = createLogger("server:kb:ingestion");

const execFileAsync = promisify(execFile);

// Text-based extensions we know how to handle
const TEXT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".csv",
  ".tsv",
  ".json",
  ".jsonl",
  ".ndjson",
  ".yaml",
  ".yml",
  ".xml",
  ".html",
  ".htm",
  ".rst",
  ".tex",
  ".log",
  ".py",
  ".js",
  ".ts",
  ".tsx",
  ".jsx",
  ".java",
  ".go",
  ".rs",
  ".rb",
  ".c",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".swift",
  ".kt",
  ".scala",
  ".sh",
  ".bash",
  ".zsh",
  ".fish",
  ".ps1",
  ".sql",
  ".graphql",
  ".gql",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".properties",
  ".env",
  ".gitignore",
  ".dockerignore",
  ".editorconfig",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".svg",
  ".mermaid",
  ".r",
  ".R",
  ".rmd",
]);

const ARCHIVE_EXTENSIONS = new Set([".zip", ".tar", ".tgz"]);

/** Bytes sniffed from the start of an unknown file to decide whether it is binary. */
const BINARY_SNIFF_BYTES = 8192;

/** Wall-clock cap for each `tar` child process. */
const TAR_TIMEOUT_MS = 5 * 60 * 1000;

const TAR_BLOCK = 512;

/** Unix file-type bits stored in the high 16 bits of a zip entry's external attributes. */
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

/** An uploaded file that has already been written to disk. */
export interface StagedFile {
  /** Logical document name (sanitized; may contain "/" for folder uploads). */
  filename: string;
  /** Path of the staged bytes on disk. Never derived from `filename`. */
  path: string;
}

export interface IngestedFile {
  name: string;
  filePath: string;
  sizeBytes: number;
  chunks: Chunk[];
}

export interface IngestionResult {
  files: IngestedFile[];
  skipped: string[];
  errors: Array<{ file: string; error: string }>;
}

export interface IngestFilesOptions {
  /** Upload/extraction limits. Defaults to the environment-derived limits. */
  limits?: KBIngestLimits;
  /** Parent directory for temporary archive extraction. Defaults to os.tmpdir(). */
  workDir?: string;
}

/**
 * Raised when an archive is refused before or during extraction (limits,
 * path traversal, links, unsupported format). The message is user-facing.
 */
export class ArchiveRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArchiveRejectedError";
  }
}

/**
 * Check if a file extension indicates a text-based file.
 */
function isTextFile(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();
  return TEXT_EXTENSIONS.has(ext);
}

/**
 * Check if a file is a PDF.
 */
function isPdf(filePath: string): boolean {
  return extname(filePath).toLowerCase() === ".pdf";
}

/**
 * Check if a file name denotes a supported archive (.zip, .tar, .tar.gz, .tgz).
 */
export function isArchive(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return true;
  const ext = extname(lower);
  return ARCHIVE_EXTENSIONS.has(ext);
}

// ---------------------------------------------------------------------------
// Archive safety helpers
// ---------------------------------------------------------------------------

function tooManyEntriesError(count: number | string, limits: KBIngestLimits): ArchiveRejectedError {
  return new ArchiveRejectedError(
    `Archive has ${count} entries; the limit is ${limits.maxArchiveEntries} (SOS_KB_MAX_ARCHIVE_ENTRIES)`,
  );
}

function tooLargeError(limits: KBIngestLimits): ArchiveRejectedError {
  return new ArchiveRejectedError(
    `Archive expands beyond the ${formatMB(limits.maxExtractedBytes)} extraction limit (SOS_KB_MAX_EXTRACTED_MB)`,
  );
}

function linkError(entryName: string, kind: string): ArchiveRejectedError {
  return new ArchiveRejectedError(
    `Archive entry "${entryName}" is a ${kind}; links and special files are not supported`,
  );
}

/**
 * Validate an archive member name and return its normalized relative path
 * ("" for the archive root). Rejects absolute paths, drive letters, NUL bytes
 * and any `..` segment — we refuse rather than silently rewrite such names.
 */
export function normalizeArchiveEntryPath(entryName: string): string {
  if (entryName.includes("\0")) {
    throw new ArchiveRejectedError("Archive entry name contains a NUL byte");
  }
  const unified = entryName.replace(/\\/g, "/");
  if (unified.startsWith("/") || /^[A-Za-z]:/.test(unified)) {
    throw new ArchiveRejectedError(`Archive entry "${entryName}" has an absolute path`);
  }
  const segments = unified.split("/");
  if (segments.includes("..")) {
    throw new ArchiveRejectedError(
      `Archive entry "${entryName}" escapes the extraction directory ("..")`,
    );
  }
  return segments.filter((s) => s !== "" && s !== ".").join("/");
}

/** Resolve `relPath` under `root`, refusing anything that lands outside it. */
function resolveInside(root: string, relPath: string): string {
  const target = resolve(root, relPath);
  if (target !== root && !target.startsWith(root + sep)) {
    throw new ArchiveRejectedError(`Archive entry "${relPath}" escapes the extraction directory`);
  }
  return target;
}

async function readHead(filePath: string, length: number): Promise<Buffer> {
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * Remove a directory tree. If plain removal fails (e.g. an extracted directory
 * had its permissions stripped), restore owner permissions and retry once.
 */
async function removeTree(dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true });
    return;
  } catch {
    // fall through to permission repair
  }
  const relax = async (current: string): Promise<void> => {
    try {
      await chmod(current, 0o700);
      const entries = await readdir(current, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) await relax(join(current, entry.name));
      }
    } catch {
      // best effort
    }
  };
  await relax(dir);
  await rm(dir, { recursive: true, force: true }).catch((err: Error) => {
    log.warn("Failed to remove temporary directory", { dir, error: err.message });
  });
}

// ---------------------------------------------------------------------------
// Zip extraction
// ---------------------------------------------------------------------------

/**
 * Extract a zip archive entry by entry, enforcing the entry-count and total
 * size limits and refusing traversal names and symbolic links.
 */
async function extractZip(
  archivePath: string,
  destDir: string,
  limits: KBIngestLimits,
): Promise<void> {
  let zip: AdmZip;
  try {
    zip = new AdmZip(archivePath);
  } catch (err) {
    throw new ArchiveRejectedError(`Not a valid zip archive: ${(err as Error).message}`);
  }

  const entries = zip.getEntries();
  if (entries.length > limits.maxArchiveEntries) {
    throw tooManyEntriesError(entries.length, limits);
  }

  let totalBytes = 0;
  for (const entry of entries) {
    const relPath = normalizeArchiveEntryPath(entry.entryName);
    if (((entry.header.attr >>> 16) & S_IFMT) === S_IFLNK) {
      throw linkError(entry.entryName, "symbolic link");
    }
    if (!relPath) continue;

    const target = resolveInside(destDir, relPath);
    if (entry.isDirectory) {
      await mkdir(target, { recursive: true });
      continue;
    }

    await mkdir(dirname(target), { recursive: true });

    // Check the *declared* size before decompressing: adm-zip allocates that
    // many bytes up front and caps inflation at it (maxOutputLength). A
    // declared size of 0 disables that cap inside adm-zip, so never inflate
    // such entries — their output would be truncated to zero bytes anyway.
    const declared = entry.header.size;
    if (declared === 0) {
      await writeFile(target, "");
      continue;
    }
    if (totalBytes + declared > limits.maxExtractedBytes) throw tooLargeError(limits);

    const data = entry.getData();
    totalBytes += data.length;
    if (totalBytes > limits.maxExtractedBytes) throw tooLargeError(limits);

    await writeFile(target, data);
    await yieldToEventLoop();
  }
}

// ---------------------------------------------------------------------------
// Tar extraction
// ---------------------------------------------------------------------------

type TarCompression = "gzip" | "none";

function hasUstarMagic(header: Buffer): boolean {
  return header.length >= 263 && header.toString("latin1", 257, 262) === "ustar";
}

/**
 * Run `tar` with an argument array (no shell). Errors are condensed into a
 * short message; an oversized listing is reported as an archive rejection.
 */
async function runTar(args: string[], maxBuffer: number): Promise<string> {
  try {
    const { stdout } = await execFileAsync("tar", args, {
      encoding: "utf8",
      maxBuffer,
      timeout: TAR_TIMEOUT_MS,
    });
    return stdout;
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
    if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      throw new ArchiveRejectedError(
        "Archive listing is too large (too many entries or excessively long names)",
      );
    }
    if (e.killed) throw new Error(`tar timed out after ${TAR_TIMEOUT_MS / 1000}s`);
    const detail = (e.stderr ?? "").trim().split("\n").slice(0, 3).join("; ");
    throw new Error(`tar failed: ${detail || e.message}`);
  }
}

function splitLines(output: string): string[] {
  return output.split("\n").filter((line) => line.length > 0);
}

/**
 * Identify the tar stream's compression and bound its decompressed size
 * *before* `tar` touches the disk. Only uncompressed and gzip-compressed POSIX
 * tar streams are accepted, so tar's own codec auto-detection cannot smuggle in
 * a format (bzip2, xz, zstd, ...) whose output we have not measured.
 */
async function inspectTarArchive(
  archivePath: string,
  limits: KBIngestLimits,
): Promise<TarCompression> {
  // The tar stream carries ~1 KB of header/padding per entry on top of file
  // contents. The precise content limit is enforced again after extraction.
  const streamCap =
    limits.maxExtractedBytes + limits.maxArchiveEntries * 3 * TAR_BLOCK + 20 * TAR_BLOCK;

  const head = await readHead(archivePath, TAR_BLOCK);

  if (head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b) {
    let total = 0;
    let firstBlock = Buffer.alloc(0);
    // Some Node versions (22) surface an AbortError from the torn-down pipeline
    // instead of the error thrown by the sink, so remember ours explicitly.
    let limitError: ArchiveRejectedError | null = null;
    try {
      await pipeline(
        createReadStream(archivePath),
        createGunzip(),
        async (source: AsyncIterable<Buffer>) => {
          for await (const chunk of source) {
            if (firstBlock.length < TAR_BLOCK) {
              firstBlock = Buffer.concat([
                firstBlock,
                chunk.subarray(0, TAR_BLOCK - firstBlock.length),
              ]);
            }
            total += chunk.length;
            if (total > streamCap) {
              limitError = tooLargeError(limits);
              throw limitError;
            }
          }
        },
      );
    } catch (err) {
      throw limitError ?? err;
    }
    if (!hasUstarMagic(firstBlock)) {
      throw new ArchiveRejectedError("Gzip payload is not a POSIX tar archive");
    }
    return "gzip";
  }

  if (hasUstarMagic(head)) {
    const { size } = await stat(archivePath);
    if (size > streamCap) throw tooLargeError(limits);
    return "none";
  }

  throw new ArchiveRejectedError(
    "Unsupported tar archive: only uncompressed or gzip-compressed POSIX tar files are accepted",
  );
}

/**
 * Extract a tar/tar.gz/tgz archive. The archive is measured and listed first;
 * extraction only runs if every entry is a regular file or directory with a
 * safe relative name and the entry count is within limits.
 */
async function extractTar(
  archivePath: string,
  destDir: string,
  limits: KBIngestLimits,
): Promise<void> {
  const compression = await inspectTarArchive(archivePath, limits);
  const codecArgs = compression === "gzip" ? ["-z"] : [];
  // ~4 KB of listing output per entry is far beyond any sane name length.
  const listBuffer = Math.max(1024 * 1024, limits.maxArchiveEntries * 4096);

  // -P keeps names verbatim in the listing (GNU tar would otherwise strip a
  // leading "/" and hide it from validation).
  const names = splitLines(await runTar(["-t", ...codecArgs, "-P", "-f", archivePath], listBuffer));
  if (names.length > limits.maxArchiveEntries) throw tooManyEntriesError(names.length, limits);

  const verbose = splitLines(
    await runTar(["-t", "-v", ...codecArgs, "-P", "-f", archivePath], listBuffer),
  );
  if (verbose.length !== names.length) {
    throw new ArchiveRejectedError("Could not reliably list archive entries");
  }

  for (let i = 0; i < names.length; i++) {
    // Both GNU tar and bsdtar print an ls-style mode string first:
    // "-" regular file, "d" directory, "l" symlink, "h" hard link, ...
    const kind = verbose[i][0];
    if (kind === "l") throw linkError(names[i], "symbolic link");
    if (kind === "h") throw linkError(names[i], "hard link");
    if (kind !== "-" && kind !== "d") throw linkError(names[i], "special file");
    normalizeArchiveEntryPath(names[i]);
  }

  await runTar(
    ["-x", ...codecArgs, "-f", archivePath, "-C", destDir, "--no-same-owner"],
    1024 * 1024,
  );
}

// ---------------------------------------------------------------------------
// Extraction orchestration
// ---------------------------------------------------------------------------

/**
 * Walk an extracted tree without following links and enforce the limits on
 * what actually landed on disk (defense in depth on top of the pre-checks).
 * Also normalizes permissions so the tree can be read and cleaned up.
 */
async function verifyExtractedTree(root: string, limits: KBIngestLimits): Promise<void> {
  let entries = 0;
  let bytes = 0;

  const visit = async (dir: string): Promise<void> => {
    await chmod(dir, 0o700);
    const items = await readdir(dir);
    for (const name of items) {
      entries++;
      if (entries > limits.maxArchiveEntries) {
        throw tooManyEntriesError(`more than ${limits.maxArchiveEntries}`, limits);
      }
      const fullPath = join(dir, name);
      const info = await lstat(fullPath);
      const relName = relative(root, fullPath);
      if (info.isSymbolicLink()) throw linkError(relName, "symbolic link");
      if (info.isDirectory()) {
        await visit(fullPath);
      } else if (info.isFile()) {
        bytes += info.size;
        if (bytes > limits.maxExtractedBytes) throw tooLargeError(limits);
        if ((info.mode & 0o600) !== 0o600) await chmod(fullPath, 0o600);
      } else {
        throw linkError(relName, "special file");
      }
    }
  };

  await visit(root);
}

/**
 * Extract an archive into a fresh temp directory and return its path.
 * The directory is removed again if extraction or verification fails.
 *
 * @param archivePath - Staged archive on disk
 * @param displayName - Logical file name (used to pick the archive format)
 */
async function extractArchive(
  archivePath: string,
  displayName: string,
  limits: KBIngestLimits,
  workDir: string,
): Promise<string> {
  await mkdir(workDir, { recursive: true });
  const destDir = await mkdtemp(join(workDir, "sos-kb-extract-"));

  try {
    const lower = displayName.toLowerCase();
    if (lower.endsWith(".zip")) {
      await extractZip(archivePath, destDir, limits);
    } else if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz") || lower.endsWith(".tar")) {
      await extractTar(archivePath, destDir, limits);
    } else {
      throw new ArchiveRejectedError(`Unsupported archive format: ${extname(displayName)}`);
    }
    await verifyExtractedTree(destDir, limits);
    return destDir;
  } catch (err) {
    await removeTree(destDir);
    throw err;
  }
}

/**
 * Recursively walk a directory and return all regular file paths.
 * Symlinks are never followed (Dirent types come from lstat).
 */
async function walkDir(dir: string): Promise<string[]> {
  const files: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true });

  for (const entry of entries) {
    // Skip hidden files/dirs and common non-content dirs
    if (
      entry.name.startsWith(".") ||
      entry.name === "node_modules" ||
      entry.name === "__pycache__"
    ) {
      continue;
    }

    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walkDir(fullPath)));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }

  return files;
}

// ---------------------------------------------------------------------------
// Per-file processing
// ---------------------------------------------------------------------------

/**
 * Extract text from a PDF file, one entry per page, using the pdf-parse v2
 * `PDFParse` class API.
 */
async function extractPdfText(filePath: string): Promise<Array<{ pageNum: number; text: string }>> {
  const { PDFParse } = await import("pdf-parse");
  const data = await readFile(filePath);
  const parser = new PDFParse({ data });
  try {
    const result = await parser.getText();
    return result.pages.map((page) => ({ pageNum: page.num, text: page.text }));
  } finally {
    await parser.destroy().catch(() => {});
  }
}

/**
 * Stamp file_path and parent_dir metadata onto every chunk produced for a file.
 */
function stampPathMetadata(chunks: Chunk[], filePath: string): void {
  const parentDir = dirname(filePath);
  for (const chunk of chunks) {
    chunk.metadata.file_path = filePath;
    chunk.metadata.parent_dir = parentDir === "." ? "" : parentDir;
  }
}

/**
 * Process a single file: read, chunk, and return results.
 * Returns null when the file has no extractable content (binary, empty, or a
 * PDF without a text layer).
 *
 * @param diskPath - Path to the file on disk (staged upload or extracted entry)
 * @param relativeName - Display name / document name; its extension selects the parser
 * @param hierarchyPath - Path relative to the upload root (for hierarchy metadata)
 * @param options - Chunking configuration
 */
async function processFile(
  diskPath: string,
  relativeName: string,
  hierarchyPath: string,
  options: ChunkOptions,
): Promise<IngestedFile | null> {
  const { size } = await stat(diskPath);
  let chunks: Chunk[];

  if (isPdf(relativeName)) {
    try {
      const pages = await extractPdfText(diskPath);
      chunks = chunkPdfPages(pages, options, relativeName);
    } catch (err) {
      throw new Error(`PDF extraction failed: ${(err as Error).message}`);
    }
  } else if (isTextFile(relativeName)) {
    let text: string;
    try {
      text = await readFile(diskPath, "utf-8");
    } catch (err) {
      throw new Error(`Text read failed: ${(err as Error).message}`);
    }
    if (!text.trim()) return null;
    chunks = chunkText(text, options, relativeName);
  } else {
    // Unknown extension: sniff the head for NUL bytes before reading it all,
    // then chunk it as text if it decodes cleanly.
    try {
      const head = await readHead(diskPath, BINARY_SNIFF_BYTES);
      if (head.includes(0)) return null;
      const text = await readFile(diskPath, "utf-8");
      if (text.includes("\0") || !text.trim()) return null;
      chunks = chunkText(text, options, relativeName);
    } catch {
      return null;
    }
  }

  if (chunks.length === 0) return null;
  stampPathMetadata(chunks, hierarchyPath);
  return { name: relativeName, filePath: hierarchyPath, sizeBytes: size, chunks };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Ingest files that have been staged on disk.
 *
 * The caller owns the staged files (and removes them); temporary archive
 * extraction directories are created and removed here.
 *
 * @param files - Staged uploads: logical name + path on disk
 * @param options - Chunking configuration
 * @param ingestOptions - Limits and temp-directory overrides
 * @returns Ingestion results with processed files, skipped files, and errors
 */
export async function ingestFiles(
  files: StagedFile[],
  options: ChunkOptions,
  ingestOptions: IngestFilesOptions = {},
): Promise<IngestionResult> {
  const limits = ingestOptions.limits ?? getKBIngestLimits();
  const workDir = ingestOptions.workDir ?? tmpdir();
  const result: IngestionResult = { files: [], skipped: [], errors: [] };

  for (const { filename, path: stagedPath } of files) {
    if (isArchive(filename)) {
      let extractDir: string;
      try {
        extractDir = await extractArchive(stagedPath, filename, limits, workDir);
      } catch (err) {
        const message = (err as Error).message;
        log.warn("Archive rejected", { file: filename, error: message });
        result.errors.push({ file: filename, error: `Archive extraction failed: ${message}` });
        continue;
      }

      try {
        const extractedFiles = await walkDir(extractDir);
        for (const extractedPath of extractedFiles) {
          const hierarchyPath = relative(extractDir, extractedPath);
          const relName = `${filename}/${hierarchyPath}`;
          try {
            const ingested = await processFile(extractedPath, relName, hierarchyPath, options);
            if (ingested) {
              result.files.push(ingested);
            } else {
              result.skipped.push(relName);
            }
          } catch (err) {
            result.errors.push({ file: relName, error: (err as Error).message });
          }
          // Keep the event loop responsive while walking large archives.
          await yieldToEventLoop();
        }
      } finally {
        await removeTree(extractDir);
      }
    } else {
      try {
        const ingested = await processFile(stagedPath, filename, filename, options);
        if (ingested) {
          result.files.push(ingested);
        } else {
          result.skipped.push(filename);
        }
      } catch (err) {
        result.errors.push({ file: filename, error: (err as Error).message });
      }
    }
  }

  log.info("Ingestion complete", {
    processed: result.files.length,
    skipped: result.skipped.length,
    errors: result.errors.length,
    totalChunks: result.files.reduce((sum, f) => sum + f.chunks.length, 0),
  });

  return result;
}

/**
 * Best-effort removal of staged upload files. Never throws.
 */
export async function removeStagedFiles(files: Array<{ path: string }>): Promise<void> {
  await Promise.all(
    files.map((f) =>
      rm(f.path, { force: true }).catch((err: Error) => {
        log.warn("Failed to remove staged upload", { path: f.path, error: err.message });
      }),
    ),
  );
}
