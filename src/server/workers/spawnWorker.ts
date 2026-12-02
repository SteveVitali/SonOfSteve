import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger } from "../../shared/logger.js";
import { listWorkers, sendWorkerCommand } from "./workerRegistry.js";

const log = createLogger("server:spawnWorker");

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, "../../..");

/** Where auto-spawned workers write stdout and stderr. */
export function workerLogPath(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.SOS_WORKSPACE_ROOT
    ? path.join(env.SOS_WORKSPACE_ROOT, "logs")
    : path.join(projectRoot, "logs");
  return path.join(dir, "worker.log");
}

/** Open the worker log for appending; fall back to no output if that fails. */
function openWorkerLog(): number | "ignore" {
  const file = workerLogPath();
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    // Owner-only: job output can contain code and chat text.
    return openSync(file, "a", 0o600);
  } catch (err: unknown) {
    log.warn("Could not open the worker log", { file, error: (err as Error).message });
    return "ignore";
  }
}

/** PIDs of worker processes spawned by this server instance. */
const spawnedPids = new Set<number>();

/**
 * Spawn a new worker process. Returns the child PID.
 * Each worker is spawned detached (own process group) so we can
 * reliably kill the entire tree (tsx wrapper + node child) via -pid.
 */
export function spawnWorkerProcess(): number {
  const workerEntry = path.resolve(projectRoot, "src/worker/index.ts");
  const tsxBin = path.resolve(projectRoot, "node_modules/.bin/tsx");

  const out = openWorkerLog();
  const child = spawn(tsxBin, [workerEntry], {
    stdio: ["ignore", out, out],
    env: process.env,
    detached: true,
  });
  // The child has its own copy of the descriptor.
  if (typeof out === "number") closeSync(out);
  // Without a listener, a failed spawn would be an uncaught error.
  child.on("error", (err) => {
    log.error("Worker process failed to start", { error: err.message });
  });
  // unref so the server can exit without waiting for the child.
  // detached gives each worker its own process group so we can
  // kill the whole tree (tsx wrapper + node grandchild) via -pid.
  child.unref();

  const pid = child.pid;
  if (pid) {
    spawnedPids.add(pid);
    child.on("exit", (code, signal) => {
      if (spawnedPids.delete(pid) && (code || signal)) {
        log.error("Worker process exited; see its log", {
          pid,
          code,
          signal,
          log: workerLogPath(),
        });
      }
    });
    log.info("Spawned worker process", { pid, log: workerLogPath() });
  }

  return pid ?? 0;
}

/**
 * Gracefully shut down all registered workers.
 * 1. Send "shutdown" command via WebSocket to every registered worker.
 * 2. Wait briefly for graceful exit.
 * 3. SIGTERM any spawned PIDs that are still alive.
 */
export async function shutdownAllWorkers(): Promise<void> {
  const workers = listWorkers();
  if (workers.length === 0 && spawnedPids.size === 0) return;

  log.info("Shutting down all workers", {
    registered: workers.length,
    spawnedPids: spawnedPids.size,
  });

  // Step 1: send WebSocket shutdown command to all registered workers
  for (const w of workers) {
    try {
      sendWorkerCommand(w.worker_id, { command: "shutdown" });
    } catch {
      // best effort
    }
  }

  // Step 2: give workers a moment to deregister gracefully
  await new Promise((r) => setTimeout(r, 2000));

  // Step 3: SIGTERM any spawned PIDs still alive.
  // Kill with -pid to terminate the entire process group
  // (tsx wrapper + the node grandchild it spawns).
  for (const pid of spawnedPids) {
    try {
      process.kill(-pid, "SIGTERM");
      log.info("Sent SIGTERM to worker process group", { pid });
    } catch {
      // Process already exited — ignore
    }
  }
  spawnedPids.clear();
}
