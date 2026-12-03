/** Workers and their live logs. */
import { BASE, request } from "./client.js";

// --- Workers ---

export interface WorkerLoopInfo {
  index: number;
  status: "idle" | "busy";
  task_id?: string;
  worktree_slot?: string;
  busy_since?: string;
}

export interface WorkerInfo {
  worker_id: string;
  hostname: string;
  pid: number;
  started_at: string;
  last_seen: string;
  status: "online" | "degraded" | "offline";
  loops: WorkerLoopInfo[];
  version?: string;
}

export async function listWorkerNodes(): Promise<{ workers: WorkerInfo[] }> {
  return request("GET", "/workers");
}

export async function getWorkerNode(id: string): Promise<{ worker: WorkerInfo }> {
  return request("GET", `/workers/${encodeURIComponent(id)}`);
}

export async function spawnWorker(): Promise<{ ok: boolean; pid: number }> {
  return request("POST", "/workers/spawn");
}

export async function shutdownWorker(id: string): Promise<{ ok: boolean }> {
  return request("POST", `/workers/${encodeURIComponent(id)}/shutdown`);
}

export async function removeWorkerEntry(id: string): Promise<{ ok: boolean }> {
  return request("DELETE", `/workers/${encodeURIComponent(id)}`);
}

export interface WorkerLogLine {
  worker_id: string;
  loop_index: number;
  task_id?: string;
  line: string;
  ts: string;
}

interface LogSubscriber {
  onLine: (line: WorkerLogLine) => void;
  onReset?: () => void;
}

/** Lines kept per worker, so a log view opened later starts with recent output. */
const LOG_CACHE_LINES = 2000;
const logSubscribers = new Map<string, Set<LogSubscriber>>();
const logCache = new Map<string, WorkerLogLine[]>();
let logStream: EventSource | null = null;

/**
 * One SSE connection carries every worker's log lines; views subscribe to the
 * workers they show. One connection per view would hit the browser's limit of
 * six per host once several workers were expanded.
 */
function openLogStream(): EventSource {
  // EventSource can't send custom headers, so pass the token as a query param.
  const token = localStorage.getItem("sos_token") || "";
  const params = new URLSearchParams();
  if (token) params.set("token", token);
  const es = new EventSource(`${BASE}/worker-logs?${params.toString()}`);

  // Every (re)connect replays the server's history: start over.
  es.onopen = () => {
    logCache.clear();
    for (const subs of logSubscribers.values()) for (const s of subs) s.onReset?.();
  };
  es.onmessage = (ev) => {
    let line: WorkerLogLine;
    try {
      line = JSON.parse(ev.data);
    } catch {
      return;
    }
    const cached = logCache.get(line.worker_id) ?? [];
    cached.push(line);
    if (cached.length > LOG_CACHE_LINES) cached.splice(0, cached.length - LOG_CACHE_LINES);
    logCache.set(line.worker_id, cached);
    for (const s of logSubscribers.get(line.worker_id) ?? []) s.onLine(line);
  };
  return es;
}

/**
 * Live log lines for one worker, starting with what's already been received.
 * `onReset` is called when the stream reconnects and replays history. Returns a
 * function that unsubscribes; the connection closes with the last subscriber.
 */
export function subscribeWorkerLogs(
  workerId: string,
  onLine: (line: WorkerLogLine) => void,
  onReset?: () => void,
): () => void {
  const subscriber: LogSubscriber = { onLine, onReset };
  const subs = logSubscribers.get(workerId) ?? new Set<LogSubscriber>();
  subs.add(subscriber);
  logSubscribers.set(workerId, subs);
  for (const line of logCache.get(workerId) ?? []) onLine(line);
  logStream ??= openLogStream();

  return () => {
    subs.delete(subscriber);
    if (subs.size === 0) logSubscribers.delete(workerId);
    if (logSubscribers.size === 0) {
      logStream?.close();
      logStream = null;
      logCache.clear();
    }
  };
}
