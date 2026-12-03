/** Knowledge bases: documents, uploads, keyword index and RAPTOR. */
import { BASE, readNDJSONStream, request } from "./client.js";

// --- Knowledge Bases ---

export type KBScope = "chat" | "create_job" | "plan_job" | "agent_task" | "all";

export interface KnowledgeBase {
  kb_id: string;
  name: string;
  description: string;
  enabled: boolean;
  owner: string;
  created_at: string;
  updated_at: string;
  scopes: KBScope[];
  chunk_count: number;
  document_count: number;
  total_size_bytes: number;
  embedding_model: string;
  chunk_size: number;
  chunk_overlap: number;
  max_chunks_per_query: number;
  min_similarity_score: number;
}

export interface KBDocument {
  name: string;
  size_bytes: number;
  chunk_count: number;
  ingested_at: string;
}

export type RetrievalSource = "vector" | "keyword" | "both";

export interface KBSearchResult {
  content: string;
  source_file: string;
  kb_name: string;
  kb_id: string;
  score: number;
  rrf_score?: number;
  retrieval_source?: RetrievalSource;
  vector_rank?: number;
  keyword_rank?: number;
  metadata: { section?: string; page?: number };
}

export interface HybridSearchStats {
  vector_only: number;
  keyword_only: number;
  both: number;
  total: number;
}

export interface KBProbeResult {
  kb_id: string;
  kb_name: string;
  probe_score: number;
  passed: boolean;
}

export interface KBSearchWithRoutingResult {
  results: KBSearchResult[];
  routing: {
    total_kbs: number;
    relevant_kbs: number;
    probes: KBProbeResult[];
  };
  retrieval_stats?: HybridSearchStats;
}

export async function searchAllKBs(params: {
  query: string;
  scopes?: KBScope[];
  max_chunks?: number;
  min_score?: number;
}): Promise<KBSearchWithRoutingResult> {
  return request("POST", "/kb/search", {
    query: params.query,
    scopes: params.scopes || ["chat", "create_job", "plan_job", "agent_task", "all"],
    max_chunks: params.max_chunks,
    min_score: params.min_score,
  });
}

export async function listKBs(): Promise<{
  kbs: KnowledgeBase[];
  raptor_status: Record<string, RaptorStatus>;
}> {
  return request("GET", "/kb");
}

export async function getKB(id: string): Promise<{ kb: KnowledgeBase; documents: KBDocument[] }> {
  return request("GET", `/kb/${id}`);
}

export async function createKB(data: {
  name: string;
  description?: string;
  scopes?: KBScope[];
  chunk_size?: number;
  chunk_overlap?: number;
  max_chunks_per_query?: number;
  min_similarity_score?: number;
}): Promise<{ kb: KnowledgeBase }> {
  return request("POST", "/kb", data);
}

export async function updateKB(
  id: string,
  data: Partial<
    Pick<
      KnowledgeBase,
      | "name"
      | "description"
      | "enabled"
      | "scopes"
      | "chunk_size"
      | "chunk_overlap"
      | "max_chunks_per_query"
      | "min_similarity_score"
    >
  >,
): Promise<{ kb: KnowledgeBase }> {
  return request("PUT", `/kb/${id}`, data);
}

export async function deleteKB(id: string): Promise<{ ok: boolean }> {
  return request("DELETE", `/kb/${id}`);
}

// Mirrors IngestProgressEvent in src/shared/kbTypes.ts (UI build is separate).
export type IngestProgressEvent =
  | { type: "job_created"; job_id: string }
  | { type: "start"; total_uploads: number }
  | { type: "file_start"; file: string }
  | { type: "file_done"; file: string; chunks: number }
  | { type: "file_skip"; file: string; reason: string }
  | { type: "file_error"; file: string; error: string }
  | {
      type: "complete";
      documents_added: number;
      chunks_added: number;
      skipped: string[];
      errors: Array<{ file: string; error: string }>;
    };

// Mirrors UploadJob types in src/shared/kbTypes.ts
export type UploadFileState = "pending" | "processing" | "done" | "skipped" | "error";

export interface UploadFileStatus {
  name: string;
  status: UploadFileState;
  chunks?: number;
  error?: string;
  skip_reason?: string;
}

export type UploadJobStatus = "processing" | "completed" | "failed";

export interface UploadJob {
  job_id: string;
  kb_id: string;
  status: UploadJobStatus;
  files: UploadFileStatus[];
  summary?: {
    documents_added: number;
    chunks_added: number;
    skipped: number;
    errors: number;
  };
  created_at: string;
  updated_at: string;
}

/**
 * Upload and ingest files into a KB, streaming NDJSON progress events.
 * Calls `onProgress` for each event. Returns `{ job_id, complete }` so the
 * caller can reconnect via polling if the stream drops.
 */
export async function ingestKBFiles(
  kbId: string,
  files: File[],
  onProgress?: (event: IngestProgressEvent) => void,
): Promise<{
  job_id: string;
  complete: Extract<IngestProgressEvent, { type: "complete" }> | null;
}> {
  const token = localStorage.getItem("sos_token") || "";
  const formData = new FormData();
  for (const file of files) {
    // When uploading a folder, webkitRelativePath preserves the hierarchy
    // (e.g. "my-folder/sub/file.txt"). Pass it as the filename so the
    // server sees the full relative path instead of just the basename.
    const name = file.webkitRelativePath || file.name;
    formData.append("files", file, name);
  }
  const res = await fetch(`${BASE}/kb/${kbId}/ingest`, {
    method: "POST",
    headers: {
      ...(token ? { "X-SOS-Token": token } : {}),
      Accept: "text/x-ndjson",
    },
    body: formData,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`${res.status}: ${text}`);
  }

  // Read the NDJSON stream line by line
  let completeEvent: Extract<IngestProgressEvent, { type: "complete" }> | null = null;
  let jobId = "";

  await readNDJSONStream<IngestProgressEvent>(res, (event) => {
    if (event.type === "job_created") jobId = event.job_id;
    if (event.type === "complete") completeEvent = event;
    onProgress?.(event);
  });

  return { job_id: jobId, complete: completeEvent };
}

/**
 * Start a file upload without streaming (fire-and-forget).
 * Returns the job_id immediately for polling.
 */
export async function ingestKBFilesAsync(kbId: string, files: File[]): Promise<{ job_id: string }> {
  const token = localStorage.getItem("sos_token") || "";
  const formData = new FormData();
  for (const file of files) {
    const name = file.webkitRelativePath || file.name;
    formData.append("files", file, name);
  }
  const res = await fetch(`${BASE}/kb/${kbId}/ingest`, {
    method: "POST",
    headers: {
      ...(token ? { "X-SOS-Token": token } : {}),
    },
    body: formData,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`${res.status}: ${text}`);
  }
  return res.json();
}

export async function searchKB(
  kbId: string,
  query: string,
  limit?: number,
): Promise<{ results: KBSearchResult[]; retrieval_stats?: HybridSearchStats }> {
  return request("POST", `/kb/${kbId}/search`, { query, limit });
}

export async function listKBDocuments(kbId: string): Promise<{ documents: KBDocument[] }> {
  return request("GET", `/kb/${kbId}/documents`);
}

export interface ChunkRecord {
  id: string;
  content: string;
  section: string;
  page: number;
  created_at: string;
}

export async function listDocumentChunks(
  kbId: string,
  docName: string,
  offset = 0,
  limit = 20,
): Promise<{ chunks: ChunkRecord[]; total: number }> {
  return request(
    "GET",
    `/kb/${kbId}/documents/${encodeURIComponent(docName)}/chunks?offset=${offset}&limit=${limit}`,
  );
}

export async function deleteKBDocument(kbId: string, docName: string): Promise<{ ok: boolean }> {
  return request("DELETE", `/kb/${kbId}/documents/${encodeURIComponent(docName)}`);
}

// --- Upload Jobs ---

export async function getUploadJob(kbId: string, jobId: string): Promise<{ job: UploadJob }> {
  return request("GET", `/kb/${kbId}/uploads/${jobId}`);
}

export async function getActiveUploadsForKB(kbId: string): Promise<{ uploads: UploadJob[] }> {
  return request("GET", `/kb/${kbId}/uploads?active=true`);
}

export async function getRecentUploadsForKB(kbId: string): Promise<{ uploads: UploadJob[] }> {
  return request("GET", `/kb/${kbId}/uploads`);
}

export async function getAllActiveUploads(): Promise<{ uploads: UploadJob[] }> {
  return request("GET", "/kb/uploads/active");
}

// --- FTS (Keyword Index) ---

export interface FtsStatus {
  indexed: boolean;
  fts_chunk_count: number;
  vector_chunk_count: number;
  needs_rebuild: boolean;
}

export async function getFtsStatus(kbId: string): Promise<FtsStatus> {
  return request("GET", `/kb/${kbId}/fts/status`);
}

export type FtsRebuildEvent =
  | { type: "reading"; message: string }
  | { type: "read_complete"; total: number }
  | { type: "batch"; indexed: number; total: number }
  | { type: "complete"; chunks_indexed: number; total: number }
  | { type: "error"; error: string };

export async function rebuildFtsIndex(
  kbId: string,
  onProgress?: (event: FtsRebuildEvent) => void,
): Promise<{ chunks_indexed: number }> {
  const token = localStorage.getItem("sos_token") || "";
  const res = await fetch(`${BASE}/kb/${kbId}/fts/rebuild`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { "X-SOS-Token": token } : {}),
      Accept: "text/x-ndjson",
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`${res.status}: ${text}`);
  }

  let chunksIndexed = 0;

  await readNDJSONStream<FtsRebuildEvent>(res, (event) => {
    if (event.type === "complete") chunksIndexed = event.chunks_indexed;
    onProgress?.(event);
  });

  return { chunks_indexed: chunksIndexed };
}

// --- RAPTOR ---

export interface RaptorStatus {
  kb_id: string;
  built: boolean;
  building: boolean;
  levels: number;
  nodes_per_level: Record<number, number>;
  total_nodes: number;
  build_duration_ms?: number;
  last_built?: string;
  build_started_at?: string;
  /** Build progress, set while `building` is true. */
  current_level?: number;
  estimated_total_levels?: number;
  clusters_completed?: number;
  clusters_total?: number;
  phase?: string;
  /** Why the last build failed. */
  error_message?: string;
}

export async function getRaptorStatus(kbId: string): Promise<{ status: RaptorStatus }> {
  return request("GET", `/kb/${kbId}/raptor/status`);
}

export interface RaptorNode {
  id: string;
  level: number;
  children_ids: string[];
  content: string;
  source_file: string;
  section: string;
}

export async function getRaptorTree(kbId: string): Promise<{ nodes: RaptorNode[] }> {
  return request("GET", `/kb/${kbId}/raptor/tree`);
}

export async function buildRaptorTree(
  kbId: string,
  config?: Record<string, unknown>,
): Promise<{ ok: boolean; message: string }> {
  return request("POST", `/kb/${kbId}/raptor/build`, { config });
}
