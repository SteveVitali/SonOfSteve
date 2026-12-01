import type { Request, Response } from "express";
import { getDb } from "../mongo.js";

const PING_TIMEOUT_MS = 2_000;

/** Ping MongoDB, failing after `timeoutMs` instead of waiting for server selection. */
export async function pingMongo(timeoutMs = PING_TIMEOUT_MS): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("MongoDB ping timed out")), timeoutMs);
  });
  try {
    await Promise.race([getDb().command({ ping: 1 }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `GET /api/health`: 200 when the server can reach MongoDB, 503 otherwise.
 * Unauthenticated, so it reports status only and never error details.
 */
export function createHealthHandler(ping: () => Promise<void> = pingMongo) {
  return async (_req: Request, res: Response) => {
    try {
      await ping();
      res.json({ status: "ok", mongo: "ok" });
    } catch {
      res.status(503).json({ status: "error", mongo: "unreachable" });
    }
  };
}
