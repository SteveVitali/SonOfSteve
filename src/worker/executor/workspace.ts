import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { createLogger } from "../../shared/logger.js";
import { withRepoLock } from "./repoLock.js";
import type { RepoEntry } from "./repoRegistry.js";
import { runAsync } from "./safeExec.js";

const log = createLogger("worker:workspace");

/**
 * Ensure the bare clone exists and is up-to-date.
 * Serialized per-repo via repoLock to prevent concurrent git fetch contention.
 */
export async function ensureClone(workspaceRoot: string, repo: RepoEntry): Promise<string> {
  const cloneDir = path.join(workspaceRoot, "clones", repo.id);

  // Async so the lease heartbeat keeps running during a first clone of a large repo.
  await withRepoLock(repo.id, async () => {
    if (!existsSync(cloneDir)) {
      mkdirSync(path.dirname(cloneDir), { recursive: true });
      log.info("Cloning repo", { repoId: repo.id, url: repo.clone });
      // `--` keeps a clone URL from being read as an option.
      await runAsync("git", ["clone", "--", repo.clone, cloneDir], { timeoutMs: 30 * 60_000 });
    } else {
      log.info("Clone exists, fetching", { repoId: repo.id });
      await runAsync("git", ["fetch", "origin"], { cwd: cloneDir, timeoutMs: 10 * 60_000 });
    }
  });

  return cloneDir;
}
