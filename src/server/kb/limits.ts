/**
 * Upload and archive-extraction limits for knowledge base ingestion.
 *
 * Read from the environment on every call (cheap) so operators can tune them
 * without code changes and tests can override them per case.
 *
 * | Variable                       | Default | Meaning                                       |
 * |--------------------------------|---------|-----------------------------------------------|
 * | `SOS_KB_MAX_UPLOAD_MB`         | 50      | Max size of a single uploaded file            |
 * | `SOS_KB_MAX_FILES_PER_UPLOAD`  | 50      | Max number of files in one upload request     |
 * | `SOS_KB_MAX_EXTRACTED_MB`      | 500     | Max total bytes extracted from one archive    |
 * | `SOS_KB_MAX_ARCHIVE_ENTRIES`   | 5000    | Max entries (files + directories) per archive |
 */

import { createLogger } from "../../shared/logger.js";

const log = createLogger("server:kb:limits");

const MB = 1024 * 1024;

export const KB_LIMIT_DEFAULTS = {
  maxUploadMB: 50,
  maxFilesPerUpload: 50,
  maxExtractedMB: 500,
  maxArchiveEntries: 5000,
} as const;

export interface KBIngestLimits {
  /** Max bytes for a single uploaded file. */
  maxUploadBytes: number;
  /** Max number of files accepted in one upload request. */
  maxFilesPerUpload: number;
  /** Max total bytes extracted from a single archive. */
  maxExtractedBytes: number;
  /** Max number of entries (files + directories) in a single archive. */
  maxArchiveEntries: number;
}

function readPositiveNumber(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  integer: boolean,
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  const value = integer ? Math.floor(parsed) : parsed;
  if (!Number.isFinite(value) || value <= 0) {
    log.warn("Ignoring invalid KB limit; using default", { name, value: raw, default: fallback });
    return fallback;
  }
  return value;
}

/**
 * Resolve the effective ingestion limits from the environment.
 */
export function getKBIngestLimits(env: NodeJS.ProcessEnv = process.env): KBIngestLimits {
  const uploadMB = readPositiveNumber(
    env,
    "SOS_KB_MAX_UPLOAD_MB",
    KB_LIMIT_DEFAULTS.maxUploadMB,
    false,
  );
  const extractedMB = readPositiveNumber(
    env,
    "SOS_KB_MAX_EXTRACTED_MB",
    KB_LIMIT_DEFAULTS.maxExtractedMB,
    false,
  );
  return {
    maxUploadBytes: Math.max(1, Math.floor(uploadMB * MB)),
    maxFilesPerUpload: readPositiveNumber(
      env,
      "SOS_KB_MAX_FILES_PER_UPLOAD",
      KB_LIMIT_DEFAULTS.maxFilesPerUpload,
      true,
    ),
    maxExtractedBytes: Math.max(1, Math.floor(extractedMB * MB)),
    maxArchiveEntries: readPositiveNumber(
      env,
      "SOS_KB_MAX_ARCHIVE_ENTRIES",
      KB_LIMIT_DEFAULTS.maxArchiveEntries,
      true,
    ),
  };
}

/** Format a byte count as a human-readable MB string for error messages. */
export function formatMB(bytes: number): string {
  const mb = bytes / MB;
  return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(2)} MB`;
}
