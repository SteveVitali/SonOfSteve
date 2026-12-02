import { Router } from "express";
import { buildWebAuth, internalAuth } from "../auth/internalAuth.js";
import { createChatRoutes } from "../chat/chatRoutes.js";
import { createImageRoutes } from "../chat/imageStore.js";
import type { ServerConfig } from "../config.js";
import { createContextWorkerRoutes } from "../context/contextRoutes.js";
import type { DiscordPoster } from "../discord/discordClient.js";
import { createKBWebRoutes, createKBWorkerRoutes } from "../kb/index.js";
import { createMemoryRoutes } from "../memory/memoryRoutes.js";
import type { SlackPoster } from "../slack/slackClient.js";
import { createGitHubRoutes } from "./githubRoutes.js";
import { createHealthHandler } from "./health.js";
import { createWebRoutes } from "./webRoutes.js";
import { createWorkerRoutes } from "./workerRoutes.js";

export function createRouter(
  config: ServerConfig,
  slackPoster?: SlackPoster,
  discordPoster?: DiscordPoster,
): Router {
  const router = Router();

  // Health check: unauthenticated, reports MongoDB reachability only
  router.get("/api/health", createHealthHandler());

  // Worker routes — require Bearer token
  router.use(
    "/api/worker",
    internalAuth(config.internalApiToken),
    createWorkerRoutes(slackPoster, discordPoster, {
      slack: config.slackJobOwner,
      discord: config.discordJobOwner,
    }),
  );
  router.use("/api/worker/kb", internalAuth(config.internalApiToken), createKBWorkerRoutes());
  router.use(
    "/api/worker/context",
    internalAuth(config.internalApiToken),
    createContextWorkerRoutes(config),
  );

  // Image serving: no token, because <img> tags (and Slack/Discord unfurls)
  // can't send headers. Image IDs are random UUIDv4s (122 bits), so they can't
  // be guessed or enumerated, and images are immutable.
  router.use("/api/web/images", createImageRoutes());

  // Web routes: optional Basic auth in front of the web token (Basic never
  // replaces the token), plus a cross-site guard. Throws on half-set Basic auth.
  const webAuth = buildWebAuth({
    token: config.webApiToken,
    basicUser: config.webBasicAuthUser,
    basicPass: config.webBasicAuthPass,
  });

  router.use("/api/web", webAuth, createWebRoutes(config));
  router.use("/api/web/chats", webAuth, createChatRoutes(config));
  router.use("/api/web/kb", webAuth, createKBWebRoutes());
  router.use("/api/web/memory", webAuth, createMemoryRoutes(config));
  router.use("/api/web/github", webAuth, createGitHubRoutes(config));

  return router;
}
