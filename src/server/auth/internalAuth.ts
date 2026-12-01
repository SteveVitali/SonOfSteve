import { createHash, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { createLogger } from "../../shared/logger.js";

const log = createLogger("server:auth");

/** Header the web UI uses for its token, so `Authorization` stays free for Basic auth. */
export const TOKEN_HEADER = "x-sos-token";

/** Constant-time string comparison (hashing first makes lengths equal). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

/** EventSource can't send headers; only its requests may carry `?token=`. */
function isEventStreamRequest(req: Request): boolean {
  return req.method === "GET" && (req.headers.accept ?? "").includes("text/event-stream");
}

/**
 * Require the API token as `Authorization: Bearer <token>` or `X-SOS-Token`.
 * `?token=` is accepted only on EventSource (SSE) requests.
 */
export function internalAuth(token: string): RequestHandler {
  if (!token) throw new Error("internalAuth: empty token");
  return (req: Request, res: Response, next: NextFunction) => {
    const header = req.headers.authorization;
    const candidates: string[] = [];
    if (header?.startsWith("Bearer ")) candidates.push(header.slice(7));
    const custom = req.headers[TOKEN_HEADER];
    if (typeof custom === "string") candidates.push(custom);
    const qToken = typeof req.query.token === "string" ? req.query.token : undefined;
    if (qToken !== undefined && isEventStreamRequest(req)) candidates.push(qToken);

    if (candidates.some((c) => safeEqual(c, token))) return next();

    if (candidates.length === 0) {
      res.status(401).json({ error: "Missing API token" });
      return;
    }
    log.warn("Invalid API token attempt", { ip: req.ip });
    res.status(403).json({ error: "Invalid API token" });
  };
}

/** HTTP Basic auth. The password may contain ':'. */
export function basicAuth(user: string, pass: string): RequestHandler {
  if (!user || !pass) throw new Error("basicAuth: user and password are both required");
  return (req: Request, res: Response, next: NextFunction) => {
    const header = req.headers.authorization;
    if (!header?.startsWith("Basic ")) {
      res.setHeader("WWW-Authenticate", 'Basic realm="Son of Steve"');
      res.status(401).send("Authentication required");
      return;
    }
    const decoded = Buffer.from(header.slice(6), "base64").toString();
    const sep = decoded.indexOf(":");
    const u = sep >= 0 ? decoded.slice(0, sep) : decoded;
    const p = sep >= 0 ? decoded.slice(sep + 1) : "";
    // Evaluate both comparisons so timing doesn't reveal which one failed.
    const okUser = safeEqual(u, user);
    const okPass = safeEqual(p, pass);
    if (!(okUser && okPass)) {
      res.setHeader("WWW-Authenticate", 'Basic realm="Son of Steve"');
      res.status(401).send("Invalid credentials");
      return;
    }
    next();
  };
}

/**
 * Refuse state-changing requests that a browser marks as cross-site. The token
 * header already blocks CSRF; this is defense in depth.
 */
export function rejectCrossSite(req: Request, res: Response, next: NextFunction): void {
  const safe = req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS";
  if (!safe && req.headers["sec-fetch-site"] === "cross-site") {
    res.status(403).json({ error: "Cross-site request refused" });
    return;
  }
  next();
}

/**
 * Throw unless web basic-auth settings are both set or both unset. A half-set
 * pair used to disable web auth entirely.
 */
export function assertBasicAuthConfig(user?: string, pass?: string): void {
  if (!!user !== !!pass) {
    throw new Error(
      "WEB_BASIC_AUTH_USER and WEB_BASIC_AUTH_PASS must be set together (or both left unset)",
    );
  }
}

/**
 * Middleware for /api/web: optional Basic auth in front of the token check
 * (Basic never replaces the token), plus a cross-site guard.
 */
export function buildWebAuth(opts: {
  token: string;
  basicUser?: string;
  basicPass?: string;
}): RequestHandler[] {
  assertBasicAuthConfig(opts.basicUser, opts.basicPass);
  const chain: RequestHandler[] = [rejectCrossSite];
  if (opts.basicUser && opts.basicPass) chain.push(basicAuth(opts.basicUser, opts.basicPass));
  chain.push(internalAuth(opts.token));
  return chain;
}
