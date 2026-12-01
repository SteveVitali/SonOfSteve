/**
 * Multipart upload handling for knowledge base ingestion.
 *
 * Uploads are streamed straight to a staging directory on disk (never buffered
 * in memory) under per-file size and per-request file-count limits (see
 * limits.ts). Staged files get random names; the client-supplied name is only
 * ever used as a logical document name, after sanitization.
 *
 * Ownership: once a request passes this middleware the route handler owns the
 * staged files and must remove them (ingestIntoKBWithJob does so when its
 * background job finishes). On a multer error, multer removes any partially
 * written files itself.
 */

import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import multer from "multer";
import { createLogger } from "../../shared/logger.js";
import type { StagedFile } from "./ingestion.js";
import { formatMB, getKBIngestLimits, type KBIngestLimits } from "./limits.js";

const log = createLogger("server:kb:upload");

/** Staged uploads older than this are presumed orphaned (e.g. server crash) and swept. */
const STALE_UPLOAD_MS = 24 * 60 * 60 * 1000;

/** Non-file form fields accepted alongside an upload (the route reads none). */
const MAX_FORM_FIELDS = 20;
const MAX_FORM_FIELD_BYTES = 64 * 1024;

/** Default directory for staged KB uploads. */
export function getDefaultUploadStagingDir(): string {
  return join(tmpdir(), "sos-kb-uploads");
}

/**
 * Turn a client-supplied multipart filename into a logical document name.
 * Keeps folder structure ("docs/sub/a.md" from a folder upload) but drops
 * empty, "." and ".." segments, normalizes backslashes, and strips control
 * characters. The result is never used as a filesystem path.
 */
export function sanitizeUploadName(raw: string): string {
  let cleaned = "";
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    if (code >= 0x20 && code !== 0x7f) cleaned += ch;
  }
  const segments = cleaned
    .replace(/\\/g, "/")
    .split("/")
    .filter((segment) => segment !== "" && segment !== "." && segment !== "..");
  return segments.join("/") || "upload";
}

/**
 * Remove staged files older than `maxAgeMs` from the staging directory.
 * Best effort; never throws.
 */
export async function sweepStaleStagedUploads(
  stagingDir: string,
  maxAgeMs = STALE_UPLOAD_MS,
): Promise<number> {
  let removed = 0;
  try {
    const names = await readdir(stagingDir);
    const cutoff = Date.now() - maxAgeMs;
    for (const name of names) {
      const fullPath = join(stagingDir, name);
      try {
        const info = await stat(fullPath);
        if (info.mtimeMs < cutoff) {
          await rm(fullPath, { recursive: true, force: true });
          removed++;
        }
      } catch {
        // raced with another cleanup — ignore
      }
    }
  } catch {
    // directory missing or unreadable — nothing to sweep
  }
  if (removed > 0) log.info("Swept stale staged uploads", { stagingDir, removed });
  return removed;
}

function uploadErrorResponse(
  err: unknown,
  limits: KBIngestLimits,
): { status: number; message: string } {
  if (err instanceof multer.MulterError) {
    switch (err.code) {
      case "LIMIT_FILE_SIZE": {
        // multer 2 attaches the client file name at runtime (not in its typings)
        const rawName = (err as { filename?: unknown }).filename;
        const subject =
          typeof rawName === "string" ? `File "${sanitizeUploadName(rawName)}"` : "A file";
        return {
          status: 413,
          message: `${subject} exceeds the ${formatMB(limits.maxUploadBytes)} per-file upload limit (SOS_KB_MAX_UPLOAD_MB).`,
        };
      }
      case "LIMIT_FILE_COUNT":
        return {
          status: 400,
          message: `Too many files in one upload: the limit is ${limits.maxFilesPerUpload} (SOS_KB_MAX_FILES_PER_UPLOAD). Upload in smaller batches or as a .zip/.tar.gz archive.`,
        };
      case "LIMIT_UNEXPECTED_FILE":
        return {
          status: 400,
          message: `Unexpected file field "${err.field ?? ""}"; send files in the "files" field.`,
        };
      default:
        return { status: 400, message: `Invalid upload: ${err.message}` };
    }
  }
  return { status: 500, message: `Upload failed: ${(err as Error).message}` };
}

export interface KBUploadMiddlewareOptions {
  /** Where staged files are written. Defaults to `<os tmpdir>/sos-kb-uploads`. */
  stagingDir?: string;
  /** Limit resolver; defaults to reading the environment on every request. */
  getLimits?: () => KBIngestLimits;
}

/**
 * Create the multipart middleware for KB uploads (field name: "files").
 * Rejects oversized files with 413 and too many files with 400.
 */
export function createKBUploadMiddleware(options: KBUploadMiddlewareOptions = {}): RequestHandler {
  const stagingDir = options.stagingDir ?? getDefaultUploadStagingDir();
  const getLimits = options.getLimits ?? (() => getKBIngestLimits());

  let ready: Promise<void> | null = null;
  const ensureStagingDir = (): Promise<void> => {
    if (!ready) {
      ready = mkdir(stagingDir, { recursive: true, mode: 0o700 }).then(() => {
        void sweepStaleStagedUploads(stagingDir);
      });
      ready.catch(() => {
        ready = null; // retry on the next request
      });
    }
    return ready;
  };

  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => {
      ensureStagingDir().then(
        () => cb(null, stagingDir),
        (err: Error) => cb(err, stagingDir),
      );
    },
  });

  return (req: Request, res: Response, next: NextFunction) => {
    const limits = getLimits();
    const handler = multer({
      storage,
      preservePath: true, // keep "folder/sub/file.md" from folder uploads (sanitized later)
      limits: {
        fileSize: limits.maxUploadBytes,
        files: limits.maxFilesPerUpload,
        // The route takes no form fields; cap them so they can't be abused either.
        fields: MAX_FORM_FIELDS,
        fieldSize: MAX_FORM_FIELD_BYTES,
        parts: limits.maxFilesPerUpload + MAX_FORM_FIELDS,
      },
    }).array("files", limits.maxFilesPerUpload);

    handler(req, res, (err?: unknown) => {
      if (!err) {
        next();
        return;
      }
      const { status, message } = uploadErrorResponse(err, limits);
      log.warn("KB upload rejected", { status, error: message });
      if (!res.headersSent) res.status(status).json({ error: message });
    });
  };
}

/**
 * Map the files multer staged for this request to `StagedFile`s with
 * sanitized logical names.
 */
export function stagedFilesFromRequest(req: Request): StagedFile[] {
  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  return files.map((f) => ({ filename: sanitizeUploadName(f.originalname), path: f.path }));
}
