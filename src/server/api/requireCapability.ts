import type { NextFunction, Request, RequestHandler, Response } from "express";
import { type CapabilityName, getCapabilities } from "../../shared/capabilities.js";

/**
 * Answer 503 with the reason when a request needs a module that is off.
 * `needed` picks the module for a request, or null to let it through.
 */
export function requireCapability(needed: (req: Request) => CapabilityName | null): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const name = needed(req);
    const capability = name ? getCapabilities()[name] : null;
    if (capability && !capability.enabled) {
      res.status(503).json({ error: capability.reason, capability: name });
      return;
    }
    next();
  };
}

/** KB reads and deletes work without keys; anything that embeds or calls an LLM doesn't. */
export function kbCapability(req: Pick<Request, "method" | "path">): CapabilityName | null {
  if (req.method !== "POST" || req.path.endsWith("/fts/rebuild")) return null;
  return req.path === "/research" || req.path.endsWith("/raptor/build") ? "research" : "knowledge";
}

/** Memory search and reflection embed or call an LLM; browsing and deleting don't. */
export function memoryCapability(req: Pick<Request, "method">): CapabilityName | null {
  return req.method === "POST" ? "memory" : null;
}
