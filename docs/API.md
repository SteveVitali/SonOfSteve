# API Reference

All endpoints require authentication, with two exceptions: `GET /api/health` and `GET /api/web/images/:id` (see [Image Endpoints](#image-endpoints-apiwebimages)). Worker endpoints use `Authorization: Bearer <SOS_INTERNAL_API_TOKEN>`. Web endpoints use `X-SOS-Token: <SOS_WEB_TOKEN>` (or `Authorization: Bearer <SOS_WEB_TOKEN>`; `SOS_WEB_TOKEN` defaults to the internal token). EventSource streams may pass `?token=` instead, since browsers can't set headers on them. If `WEB_BASIC_AUTH_USER`/`WEB_BASIC_AUTH_PASS` are set, web endpoints need valid HTTP Basic credentials **as well as** the token (send the token in `X-SOS-Token`). State-changing requests that a browser marks `Sec-Fetch-Site: cross-site` are refused.

## Worker Endpoints (`/api/worker`)

### Register Worker

```
POST /api/worker/register
```

Registers a worker process with the server's in-memory registry.

**Body:**
```json
{
  "worker_id": "my-laptop-pid12345",
  "hostname": "my-laptop",
  "pid": 12345,
  "version": "0.2.0"
}
```

**Response (200):** `{ "worker": { "worker_id": "...", "hostname": "...", "pid": 12345, ... } }`

### Report Worker Status

```
POST /api/worker/status
```

Reports per-loop status (idle/busy, current task, worktree slot).

**Body:**
```json
{
  "worker_id": "my-laptop-pid12345",
  "loops": [
    { "index": 0, "status": "idle" },
    { "index": 1, "status": "busy", "task_id": "abc123", "worktree_slot": "my-app-n-0", "busy_since": "2025-..." }
  ]
}
```

**Response (200):** `{ "ok": true }`

### Deregister Worker

```
POST /api/worker/deregister
```

Removes the worker from the in-memory registry (called on graceful shutdown).

**Body:** `{ "worker_id": "my-laptop-pid12345" }`

**Response (200):** `{ "ok": true }`

### WebSocket: Log Streaming & Commands

```
ws://host/api/worker/ws?worker_id=...&token=...
```

Bidirectional WebSocket connection. Workers send JSON log lines; server can send commands.

**Worker → Server (log line):**
```json
{ "worker_id": "...", "loop_index": 0, "task_id": "abc123", "line": "...", "ts": "2025-..." }
```

**Server → Worker (command):**
```json
{ "command": "shutdown" }
```

### Poll for Jobs

```
GET /api/worker/jobs/poll?requested_by=owner&limit=10
```

Returns jobs eligible for claiming: `QUEUED` jobs or `RUNNING`/`FIXING_CI` jobs with expired leases.

**Query params:**
- `requested_by` (required) — Slack user ID; only returns jobs for this user
- `limit` (optional, default 10, max 50)

**Response:**
```json
{
  "jobs": [{ "task_id": "...", "status": "QUEUED", ... }]
}
```

### Claim a Job

```
POST /api/worker/jobs/:task_id/claim
```

Atomically claims a job with a lease. Returns 409 if already claimed or not eligible.

**Body:**
```json
{
  "requested_by": "U...",
  "node_id": "my-laptop:worker-0",
  "lease_seconds": 120
}
```

**Response (200):** `{ "job": { ... } }`
**Response (409):** `{ "error": "Claim failed: job not eligible or already claimed" }`

### Heartbeat

```
POST /api/worker/jobs/:task_id/heartbeat
```

Extends the lease. Must be called by the current owner while status is `RUNNING` or `FIXING_CI`.

**Body:**
```json
{
  "node_id": "my-laptop:worker-0",
  "extend_seconds": 120
}
```

**Response (200):** `{ "ok": true, "lease_expires_at": "2024-..." }`
**Response (409):** `{ "error": "Heartbeat rejected: not owner or not active" }`

### Report Event

```
POST /api/worker/jobs/:task_id/events
```

Appends a structured event to the job's event log. Some events trigger Slack updates and/or job field updates.

**Body:**
```json
{
  "node_id": "my-laptop:worker-0",
  "type": "PR_CREATED",
  "payload": { "url": "https://github.com/org/repo/pull/42" }
}
```

**Event types that update job fields:**
- `PR_CREATED { url }` → appends to `pr_urls`
- `CI_STATUS { status, conclusion, url }` → sets `ci`
- `REPO_RESOLVED { repoId }` → appends to `repos_resolved`
- `WORKTREE_READY { branch }` → sets `branch_name`
- `CI_FIX_STARTED` → sets status to `FIXING_CI`

**Event types that trigger Slack/Discord notifications:**
`PR_CREATED`, `CI_FAILED`, `CI_STATUS`, `DONE`, `FAILED`, `CANCELED`

### Complete a Job

```
POST /api/worker/jobs/:task_id/complete
```

Sets status to `DONE`, clears lease fields, posts Slack summary.

**Body:**
```json
{
  "node_id": "my-laptop:worker-0",
  "result_summary": "Fixed auth bug. PR: https://...",
  "pr_urls": ["https://github.com/org/repo/pull/42"],
  "ci": { "provider": "github_actions" }
}
```

### Fail a Job

```
POST /api/worker/jobs/:task_id/fail
```

Sets status to `FAILED`, clears lease fields, posts Slack failure message.

**Body:**
```json
{
  "node_id": "my-laptop:worker-0",
  "error": {
    "code": "EXECUTION_ERROR",
    "message": "Claude Code produced no changes",
    "details": "..."
  },
  "pr_urls": [],
  "ci": null
}
```

### Check Job Status

```
GET /api/worker/jobs/:task_id/status
```

Returns the current status of a job (used by workers to check for cancellation mid-execution).

**Response (200):** `{ "status": "RUNNING" }`

### Requeue a Job

```
POST /api/worker/jobs/:task_id/requeue
```

Requeues a running job back to `QUEUED` with a backoff delay. Used when no worktree slot is available.

**Body:**
```json
{
  "node_id": "my-laptop:worker-0",
  "reason": "no_worktree_slot"
}
```

**Response (200):** `{ "job": { ... } }`
**Response (409):** `{ "error": "Requeue failed: not owner or not active" }`

### Await Approval

```
POST /api/worker/jobs/:task_id/await-approval
```

Sets job status to `WAITING_FOR_APPROVAL` after creating a draft PR. The job pauses until manually promoted.

**Body:**
```json
{
  "node_id": "my-laptop:worker-0",
  "result_summary": "Draft PR created. Awaiting approval.",
  "pr_urls": ["https://github.com/org/repo/pull/42"]
}
```

**Response (200):** `{ "job": { ... } }`

### Submit Plan

```
POST /api/worker/jobs/:task_id/submit-plan
```

Submits the generated plan after a planning phase. Transitions job from `PLANNING` to `PENDING_CONFIRMATION`. Posts the plan to Slack for user review.

**Body:**
```json
{
  "node_id": "my-laptop:worker-0",
  "plan_summary": "## Implementation Plan\n1. Update auth module...\n2. Add tests...",
  "metrics": { "durations": { "plan_ms": 12000 }, "claude": { "sessions": [...] } }
}
```

**Response (200):** `{ "job": { ... } }`
**Response (409):** `{ "error": "Submit plan failed: not owner or not in PLANNING status" }`

### Fetch Slack Thread (Proxy)

```
GET /api/worker/slack/thread?channel_id=C...&thread_ts=1234567890.123456
```

Server fetches the Slack thread on behalf of the worker (workers don't hold Slack tokens). Returns up to 20 messages, each truncated to 2000 chars.

**Response:**
```json
{
  "messages": [
    { "user": "U...", "text": "fix the auth bug", "ts": "1234567890.123456" }
  ]
}
```

### Fetch Discord Thread (Proxy)

```
GET /api/worker/discord/thread?channel_id=123...&thread_id=456...
```

Server fetches a Discord thread on behalf of the worker (workers don't hold Discord tokens). Returns up to 20 messages, each truncated to 2000 chars.

**Response:**
```json
{
  "messages": [
    { "user": "123456789", "text": "fix the auth bug", "id": "987654321", "files": [] }
  ]
}
```

### Unified Context Assembly

```
POST /api/worker/context
```

Assembles unified context from both Knowledge Bases and Memory for injection into LLM prompts. Searches KB and Memory in parallel, normalizes results into a common format, optionally cross-ranks via an LLM listwise reranker with sufficiency assessment, and automatically escalates to deep research when context is insufficient.

**Body:**
```json
{
  "query": "how does the auth module work",
  "owner": "U12345",
  "scopes": ["chat", "all"],
  "allowDeep": true,
  "maxTokens": 3500
}
```

- `query` (required) — the user's query text
- `owner` (required) — owner ID (e.g., Slack user ID) for memory retrieval
- `scopes` (required) — KB scope filter array
- `allowDeep` (optional, default: `true`) — whether to allow automatic escalation to deep research. `SOS_CONTEXT_DEEP_ENABLED=false` turns escalation off whatever this says
- `maxTokens` (optional, default: from config) — shared token budget for the final context string

**Response:**
```json
{
  "context": "formatted context string for prompt injection",
  "profile": "synthesized user profile string",
  "metadata": {
    "kb_items_used": 3,
    "memory_items_used": 2,
    "reranker_called": true,
    "deep_escalation": false,
    "total_duration_ms": 1250
  }
}
```

- `context` — the assembled context string (KB + Memory items, ranked and serialized within token budget)
- `profile` — the user profile from the memory system (always-included preamble)
- `metadata.reranker_called` — whether the LLM reranker was invoked (only runs when both KB and Memory have results)
- `metadata.deep_escalation` — whether the system auto-escalated to the deep research pipeline due to insufficient context

---

### Search Knowledge Bases

```
POST /api/worker/kb/search
```

Searches enabled knowledge bases by scope, with the worker token. The bundled worker fetches job context from `POST /api/worker/context` instead.

**Body:**
```json
{
  "query": "how does the auth module work",
  "scopes": ["create_job", "all"],
  "max_chunks": 10,
  "min_score": 0.3
}
```

**Response:**
```json
{
  "results": [
    {
      "content": "The auth module uses JWT tokens...",
      "source_file": "design-docs/auth.md",
      "kb_name": "Design Docs",
      "kb_id": "uuid",
      "score": 0.87,
      "rrf_score": 0.032,
      "metadata": { "section": "Authentication Flow", "file_path": "design-docs/auth.md", "parent_dir": "design-docs" }
    }
  ]
}
```

- `score` — original similarity score (vector) or BM25 score (keyword-only hit)
- `rrf_score` — Reciprocal Rank Fusion score when hybrid search is used (present only for hybrid results)

---

## Web Endpoints (`/api/web`)

### List Jobs

```
GET /api/web/jobs?status=RUNNING&requested_by=owner&q=auth&limit=50&offset=0&sort_by=created_at&sort_order=desc
```

All query params are optional. `DELETED` jobs are excluded by default unless `status=DELETED` is explicitly requested.

**Response:**
```json
{
  "jobs": [{ ... }],
  "total": 42
}
```

### Get Job Detail

```
GET /api/web/jobs/:task_id
```

Returns the full job document including events.

**Response:** `{ "job": { ... } }`

### Create Job

```
POST /api/web/jobs
```

Creates a job with `source.type = "web_create"`.

**Body:**
```json
{
  "requested_by": "U...",
  "task_text": "Fix the login endpoint",
  "repo_hint": "my-api",
  "test_level": "fast",
  "ci_fix_enabled": true,
  "reviewers": ["alice"]
}
```

**Response (201):** `{ "job": { ... } }`

### Cancel Job

```
POST /api/web/jobs/:task_id/cancel
```

Sets status to `CANCELED` if not already terminal. Posts Slack update.

**Response (200):** `{ "job": { ... } }`
**Response (409):** `{ "error": "Cannot cancel: job is terminal or not found" }`

### Confirm Plan

```
POST /api/web/jobs/:task_id/confirm-plan
```

Confirms a plan for a job in `PENDING_CONFIRMATION` status. Creates a new execution job based on the confirmed plan.

**Response (200):** `{ "job": { ... } }` (the new execution job)
**Response (409):** `{ "error": "Job not in PENDING_CONFIRMATION status" }`

### Retry Job

```
POST /api/web/jobs/:task_id/retry
```

Creates a **new** job (new `task_id`) with `parent_task_id` linking to the original. Only allowed if original status is `FAILED` or `CANCELED`.

**Response (201):** `{ "job": { ... } }` (the new job)

### Delete Job (Soft)

```
DELETE /api/web/jobs/:task_id
```

Sets status to `DELETED`. Cannot delete `RUNNING` or `FIXING_CI` jobs (cancel first).

**Response (200):** `{ "job": { ... } }`
**Response (409):** `{ "error": "Cannot delete: job is RUNNING or not found" }`

### Self-Review PR

```
POST /api/web/jobs/self-review-pr
```

Creates a `self_review_pr` job that checks out an existing PR branch, runs a self-review pass (Claude as Staff Engineer reviewer), fixes issues, and pushes.

**Body:**
```json
{
  "requested_by": "U...",
  "pr_url": "https://github.com/org/repo/pull/42"
}
```

**Response (201):** `{ "job": { ... } }`

### Add PR Review Comments

```
POST /api/web/jobs/add-review-comments
```

Creates an `add_pr_review_comments` job that reviews a PR and posts inline review comments on GitHub.

**Body:**
```json
{
  "requested_by": "U...",
  "pr_url": "https://github.com/org/repo/pull/42"
}
```

**Response (201):** `{ "job": { ... } }`

### Respond to PR Comments (Direct)

```
POST /api/web/jobs/respond-to-comments
```

Creates a `respond_to_pr_comments` job for an arbitrary PR URL.

**Body:**
```json
{
  "requested_by": "U...",
  "pr_url": "https://github.com/org/repo/pull/42"
}
```

**Response (201):** `{ "job": { ... } }`

### Respond to PR Comments (From Existing Job)

```
POST /api/web/jobs/:task_id/respond-to-comments
```

Creates a `respond_to_pr_comments` job using the PR URL from an existing job.

**Response (201):** `{ "job": { ... } }`

### Promote Draft PR

```
POST /api/web/jobs/:task_id/promote-pr
```

Promotes a draft PR to ready-for-review and optionally adds reviewers. Only valid when job status is `WAITING_FOR_APPROVAL`.

**Body (optional):**
```json
{ "reviewers": ["alice", "bob"] }
```

**Response (200):** `{ "job": { ... } }`

### List Users

```
GET /api/web/users
```

Returns distinct `requested_by` values from non-deleted jobs (for filter dropdowns).

**Response:** `{ "users": ["U1234", "U5678"] }`

### Get Capabilities

```
GET /api/web/capabilities
```

Which optional modules have the keys they need. A module that's off has a `reason`, and its other endpoints answer 503.

**Response:**
```json
{
  "capabilities": {
    "knowledge": { "enabled": false, "reason": "Knowledge bases need an embedding key: ..." },
    "research": { "enabled": false, "reason": "..." },
    "memory": { "enabled": false, "reason": "..." },
    "images": { "enabled": true }
  }
}
```

### Get Identity

```
GET /api/web/identity
```

Returns the ID every job is queued under (`SOS_OWNER_ID`, default `owner`).

**Response:** `{ "jobOwner": "owner" }`

### Resolve Slack User

```
GET /api/web/slack/user/:user_id
POST /api/web/slack/users   (batch: body { "user_ids": ["U1", "U2"] })
```

Resolves Slack user IDs to display names.

---

## PR Endpoints (`/api/web`)

> **Note:** The legacy `GET /api/web/prs` endpoint has been replaced by the GitHub Hub `GET /api/web/github/prs` endpoint which uses the MongoDB sync cache. See [GitHub Hub Endpoints](#github-hub-endpoints-apiwebgithub).

### Batch PR Stats

```
POST /api/web/prs/stats
```

Returns review-comment stats for up to 20 PR URLs from the synced `github_prs` collection (no GitHub calls). Each URL is looked up as `owner/repo#N`; PRs that haven't been synced get zeros. The Jobs page uses it for PR comment badges.

**Body:** `{ "urls": ["https://github.com/acme/api/pull/42"] }`

**Response:** `{ "stats": { "https://github.com/acme/api/pull/42": { "total_threads": 3, "total_comments": 7, "unresolved_threads": 1, "unaddressed_threads": 1 } } }`

---

## Registry Endpoints (`/api/web`)

### Get Registry

```
GET /api/web/registry
```

Returns `repo-registry.yaml` contents as JSON.

**Response:** `{ "registry": { "repos": { ... } } }`

### Update Registry

```
PUT /api/web/registry
```

Writes JSON back to `repo-registry.yaml`.

**Body:** `{ "repos": { ... } }`

**Response (200):** `{ "ok": true }`

---

## Worktree Endpoints (`/api/web`)

### Get Worktree Status

```
GET /api/web/worktrees
```

Returns the status of all worktree slots across all repos, including lock status.

**Response:**
```json
{
  "worktrees": {
    "my-app": [
      { "slotName": "my-app-n-0", "inUse": true, "taskId": "abc123", "acquiredAt": "2025-..." },
      { "slotName": "my-app-n-1", "inUse": false }
    ]
  }
}
```

---

## Worker Management Endpoints (`/api/web`)

### List Workers

```
GET /api/web/workers
```

Returns all registered workers with their current loop statuses.

**Response:** `{ "workers": [{ "worker_id": "...", "status": "online", "loops": [...] }] }`

### Get Worker

```
GET /api/web/workers/:id
```

Returns a single worker's details.

**Response:** `{ "worker": { ... } }`

### Spawn Worker

```
POST /api/web/workers/spawn
```

Spawns a new detached worker process on the local machine via `child_process.spawn`. No request body is needed.

**Response (200):** `{ "ok": true, "pid": 12345 }`

### Shutdown Worker

```
POST /api/web/workers/:id/shutdown
```

Sends a shutdown command via WebSocket. Falls back to `SIGTERM` if the worker doesn't have a WebSocket connection.

**Response (200):** `{ "ok": true }`

### Remove Worker Entry

```
DELETE /api/web/workers/:id
```

Removes a stale/offline worker from the in-memory registry.

**Response (200):** `{ "ok": true }`

### Subscribe to All Worker Logs (SSE)

```
GET /api/web/worker-logs
```

One Server-Sent Events stream for every worker, so a page needs one connection however many log views it shows. It first replays each worker's buffered history (up to 1,000 lines per worker), then streams live lines, including from workers that register later. The web UI uses this.

**Events:**
- `data: { "worker_id": "...", "loop_index": 0, "task_id": "...", "line": "...", "ts": "..." }`
- `event: worker-closed`, `data: { "worker_id": "..." }` when a worker deregisters.

### Subscribe to One Worker's Logs (SSE)

```
GET /api/web/workers/:id/logs?loop=0
```

The same for one worker; the stream ends when that worker deregisters.

**Query params:**
- `loop` (optional): only lines from this worker loop.

**Events:** `data: { "worker_id": "...", "loop_index": 0, "task_id": "...", "line": "...", "ts": "..." }`

---

## Chat Endpoints (`/api/web/chats`)

### Create Conversation

```
POST /api/web/chats
```

Creates a new chat conversation.

**Response:** `{ "conversation": { "id": "...", "messages": [] } }`

### List Conversations

```
GET /api/web/chats?limit=50&offset=0
```

**Response:** `{ "conversations": [...], "total": 10 }`

### Get Conversation

```
GET /api/web/chats/:id
```

**Response:** `{ "conversation": { "id": "...", "messages": [...] } }`

### Send Message

```
POST /api/web/chats/:id/messages
```

Sends a user message and returns Steve's LLM-routed reply. May trigger job creation, status checks, etc.

**Body:** `{ "text": "fix the auth bug in my-api" }`

**Response:**
```json
{
  "userMessage": { "id": "...", "role": "user", "text": "...", "at": "..." },
  "assistantMessage": { "id": "...", "role": "assistant", "text": "...", "at": "...", "action": { "command": "create_job", "task_id": "..." } },
  "action": { "command": "create_job", "taskId": "..." }
}
```

### Poll for Updates

```
GET /api/web/chats/:id/updates?since=2025-...
```

Returns messages added since the given ISO timestamp (used for receiving async job status notifications pushed into the conversation).

**Response:** `{ "messages": [...] }`

### Delete Conversation

```
DELETE /api/web/chats/:id
```

**Response (200):** `{ "ok": true }`

---

## Image Endpoints (`/api/web/images`)

### Get Generated Image

```
GET /api/web/images/:id
```

Serves a generated image (from the `generated_images` collection) as binary data with the stored content type. **No authentication required** — image IDs are unguessable UUIDs and images are immutable, which allows `<img>` tags in the chat UI to load them directly.

**Response (200):** binary image data
**Response (404):** image not found or expired (90-day TTL)

---

## Model Registry Endpoints (`/api/web`)

### Get Model Registry

```
GET /api/web/models
```

Returns the active model assignments for all roles (routing, titleGeneration, research, raptorSummarization, embedding, imageGeneration, memory, context).

**Response:**
```json
{
  "models": {
    "routing": { "model": "claude-haiku-5-5", "envVar": "SOS_LLM_MODEL" },
    "titleGeneration": { "model": "claude-haiku-5-5", "envVar": "SOS_TITLE_MODEL" },
    "research": { "model": "gpt-4.1-mini", "envVar": "SOS_RESEARCH_LLM_MODEL" },
    "raptorSummarization": { "model": "gpt-4.1-mini", "envVar": "SOS_RAPTOR_MODEL" },
    "embedding": { "model": "text-embedding-3-small", "envVar": "SOS_EMBEDDING_MODEL" },
    "imageGeneration": { "model": "gpt-image-1", "envVar": "SOS_IMAGE_MODEL" },
    "memory": { "model": "gpt-4.1-mini", "envVar": "SOS_MEMORY_MODEL" },
    "context": { "model": "gpt-4.1-mini", "envVar": "SOS_CONTEXT_MODEL" }
  }
}
```

### Get Available Models

```
GET /api/web/available-models
```

Proxies the LiteLLM `/model/info` endpoint to return available chat models. Results are cached for 60 seconds. Uses resolved provider settings (YAML > env > default) for the base URL.

**Response:**
```json
{
  "models": ["anthropic/claude-sonnet-5-5", "gpt-4.1-mini", ...],
  "imageModels": ["gpt-image-1", ...],
  "provider": "openai_compatible"
}
```

### Get Model Config (YAML Overrides)

```
GET /api/web/model-config
```

Returns the resolved model for each role, the overrides in `model-config.yaml`, and the provider settings. The stored API key is never returned.

**Response:**
```json
{
  "models": { "routing": { "model": "claude-haiku-5-5", "source": "default", "envVar": "SOS_LLM_MODEL" } },
  "overrides": { "research": "gpt-4.1-mini" },
  "path": "/path/to/model-config.yaml",
  "provider": { "provider": "anthropic", "api_key_set": false },
  "providerResolved": {
    "provider": "anthropic",
    "base_url": "",
    "api_key_set": true,
    "source": { "provider": "default", "base_url": "default", "api_key": "env" }
  }
}
```

### Update Model Config

```
PUT /api/web/model-config
```

Writes model overrides and provider settings to `model-config.yaml`. Model changes apply right away; provider settings apply when the server restarts. Leave `api_key` out to keep the stored key, or send `null` to clear it.

**Body:**
```json
{
  "overrides": { "routing": "claude-sonnet-5-5", "research": "gpt-4.1-mini" },
  "provider": { "provider": "openai_compatible", "base_url": "http://localhost:4000" }
}
```

**Response (200):** `{ "ok": true, "models": { ... } }`

**Response (400):** a routing or title model that Anthropic's API won't accept, such as `claude-sonnet-5.5` (checked only when the main provider is Anthropic).

### Reload Model Config

```
POST /api/web/model-config/reload
```

Force-reloads model config from disk.

**Response (200):** `{ "ok": true, "models": { ... } }`

---

## Routing Config Endpoints (`/api/web`)

### Get Routing Config

```
GET /api/web/routing-config
```

Returns the current `routing-config.yaml` contents as JSON, along with the file path.

**Response:** `{ "config": { ... }, "path": "/path/to/routing-config.yaml" }`

### Update Routing Config

```
PUT /api/web/routing-config
```

Writes JSON back to `routing-config.yaml`.

**Body:** `{ "system_prompt": "...", "model": "...", "actions": { ... } }`

**Response (200):** `{ "ok": true }`

### Reload Routing Config

```
POST /api/web/routing-config/reload
```

Force-reloads the routing config from disk (useful after manual edits).

**Response (200):** `{ "ok": true }`

---

## Knowledge Base Endpoints (`/api/web/kb`)

### Create Knowledge Base

```
POST /api/web/kb
```

**Body:**
```json
{
  "name": "Design Docs",
  "description": "Company design documents and architecture guides",
  "scopes": ["chat", "create_job"],
  "chunk_size": 512,
  "chunk_overlap": 50,
  "max_chunks_per_query": 5,
  "min_similarity_score": 0.3
}
```

**Response (201):** `{ "kb": { ... } }`

### List Knowledge Bases

```
GET /api/web/kb?owner=default
```

**Response:** `{ "kbs": [{ "kb_id": "...", "name": "...", ... }] }`

### Get Knowledge Base

```
GET /api/web/kb/:id
```

Returns the KB metadata and its list of ingested documents.

**Response:** `{ "kb": { ... }, "documents": [{ "name": "auth.md", "size_bytes": 1024, "chunk_count": 5, "ingested_at": "..." }] }`

### Update Knowledge Base

```
PUT /api/web/kb/:id
```

**Body:** Partial update — any of: `name`, `description`, `enabled`, `scopes`, `chunk_size`, `chunk_overlap`, `max_chunks_per_query`, `min_similarity_score`.

**Response:** `{ "kb": { ... } }`

### Delete Knowledge Base

```
DELETE /api/web/kb/:id
```

Drops the vector table and removes all metadata.

**Response:** `{ "ok": true }`

### Ingest Files

```
POST /api/web/kb/:id/ingest
Content-Type: multipart/form-data
```

Upload files for ingestion. Supports text files (`.md`, `.txt`, `.py`, `.ts`, etc.), PDFs (text extracted per page), archives (`.zip`, `.tar`, `.tar.gz`), and entire folders (via the web UI's folder picker). Archives and folders are auto-expanded and the directory hierarchy is preserved in vector metadata (`file_path`, `parent_dir`). Chunk content is enriched with breadcrumb paths before embedding for better retrieval.

Files are streamed to disk and processed by a background upload job, so the request returns as soon as the job exists. Limits (see [Configuration](CONFIGURATION.md#knowledge-base-embeddings)): up to `SOS_KB_MAX_FILES_PER_UPLOAD` files (default 50, else `400`) of at most `SOS_KB_MAX_UPLOAD_MB` each (default 50 MB, else `413`); each archive may expand to at most `SOS_KB_MAX_EXTRACTED_MB` (default 500 MB) across `SOS_KB_MAX_ARCHIVE_ENTRIES` entries (default 5000). Archives with absolute paths, `..` segments, links or special files are rejected and reported as a `file_error`.

Documents are identified by name (the uploaded file's relative path, or `archive.zip/inner/path` for archive members). Uploading a document whose name already exists in the KB **replaces** it: its old chunks are removed from the vector store and keyword index and the document metadata and KB stats are updated, instead of adding a duplicate. Re-uploading an archive also removes documents for members that are no longer in it (unless the new archive fails to extract, in which case the previous version is kept).

#### Streaming mode (NDJSON)

When the request includes `Accept: text/x-ndjson`, the endpoint streams real-time per-file progress events as newline-delimited JSON instead of returning a single JSON response. Each line is a JSON object with a `type` field:

| Event type | Fields | Meaning |
|---|---|---|
| `start` | `total_uploads` | Ingestion beginning |
| `file_start` | `file` | A file is being processed |
| `file_done` | `file`, `chunks` | File successfully ingested |
| `file_skip` | `file`, `reason` | File skipped (unsupported/empty) |
| `file_error` | `file`, `error` | File failed |
| `complete` | `documents_added`, `chunks_added`, `skipped`, `errors` | All files processed |

**Example stream:**
```
{"type":"start","total_uploads":3}
{"type":"file_start","file":"docs/auth.md"}
{"type":"file_done","file":"docs/auth.md","chunks":12}
{"type":"file_start","file":"image.png"}
{"type":"file_skip","file":"image.png","reason":"unsupported or empty"}
{"type":"complete","documents_added":1,"chunks_added":12,"skipped":["image.png"],"errors":[]}
```

#### Legacy mode (JSON)

Without the `Accept: text/x-ndjson` header, the endpoint returns a single JSON response after all files are processed:

**Response:**
```json
{
  "documents_added": 3,
  "chunks_added": 47,
  "skipped": ["image.png"],
  "errors": []
}
```

### List All Active Uploads

```
GET /api/web/kb/uploads/active
```

Returns all in-progress upload jobs across all knowledge bases.

**Response:** `{ "uploads": [{ "job_id": "...", "kb_id": "...", "status": "processing", "total_files": 5, "files_done": 3, ... }] }`

### List KB Uploads

```
GET /api/web/kb/:id/uploads?active=true
```

Returns upload jobs for a specific KB. When `active=true`, only returns in-progress jobs; otherwise returns recent jobs.

**Response:** `{ "uploads": [{ "job_id": "...", "kb_id": "...", "status": "complete", ... }] }`

### Get Upload Job

```
GET /api/web/kb/:id/uploads/:jobId
```

Returns a specific upload job's details and per-file status.

**Response:** `{ "job": { "job_id": "...", "kb_id": "...", "status": "complete", "total_files": 3, "files_done": 3, "files": [...] } }`

### Cross-KB Search (with routing metadata)

```
POST /api/web/kb/search
```

Search across all enabled knowledge bases using two-stage routing. Returns results plus routing metadata showing which KBs were probed and which passed the similarity threshold.

**Body:**
```json
{
  "query": "auth flow",
  "scopes": ["chat", "create_job"],
  "max_chunks": 10,
  "min_score": 0.3
}
```

**Response:**
```json
{
  "results": [{ "content": "...", "source_file": "...", "kb_name": "...", "kb_id": "...", "score": 0.87, "metadata": { "file_path": "docs/api/auth.md", "parent_dir": "docs/api" } }],
  "routing": {
    "total_kbs": 3,
    "relevant_kbs": 2,
    "probes": [
      { "kb_id": "...", "kb_name": "Design Docs", "probe_score": 0.91, "passed": true },
      { "kb_id": "...", "kb_name": "Slack History", "probe_score": 0.12, "passed": false }
    ]
  }
}
```

### Search Single KB

```
POST /api/web/kb/:id/search
```

Search within a specific KB (for testing/debugging).

**Body:** `{ "query": "auth flow", "limit": 5 }`

**Response:** `{ "results": [{ "content": "...", "source_file": "...", "score": 0.87, ... }] }`

### List Document Chunks

```
GET /api/web/kb/:id/documents/:name/chunks?offset=0&limit=20
```

Paginated list of chunks for a specific document. Limit is capped at 100.

**Response:** `{ "chunks": [{ "id": "...", "content": "...", "section": "...", "page": 0, "file_path": "docs/api/auth.md", "parent_dir": "docs/api", "created_at": "..." }], "total": 47 }`

### List Documents

```
GET /api/web/kb/:id/documents
```

**Response:** `{ "documents": [{ "name": "...", "size_bytes": ..., "chunk_count": ..., "ingested_at": "..." }] }`

### Delete Document

```
DELETE /api/web/kb/:id/documents/:name
```

Removes a document and its chunks from both the vector store and MongoDB.

**Response:** `{ "ok": true }`

### FTS Index Status

```
GET /api/web/kb/:id/fts/status
```

Returns the current state of the SQLite FTS5 keyword index for a knowledge base.

**Response:**
```json
{
  "kb_id": "uuid",
  "indexed": true,
  "fts_rows": 47,
  "needs_rebuild": false
}
```

- `indexed` — whether an FTS index file exists for this KB
- `fts_rows` — number of rows in the FTS index
- `needs_rebuild` — heuristic: `true` if `fts_rows < kb.chunk_count` or if `kb.chunk_count > 0` and `indexed` is `false`

### Rebuild FTS Index

```
POST /api/web/kb/:id/fts/rebuild
```

Drops and rebuilds the FTS5 keyword index from all level-0 chunks in the vector store. Use this after schema changes or if the FTS index is out of sync.

**Response:**
```json
{
  "ok": true,
  "rows_indexed": 47
}
```

---

## Research Pipeline Endpoints (`/api/web/kb`)

### Run Research Pipeline

```
POST /api/web/kb/research
```

Runs the advanced RAG research pipeline on a query against selected knowledge base scopes.

**Body:**
```json
{
  "query": "how does the auth module handle rate limiting?",
  "scopes": ["chat", "all"],
  "strategy": "deep",
  "config_overrides": { "max_iterations": 2, "model": "gpt-4.1-mini" },
  "owner": "default"
}
```

- `strategy` — `"simple"`, `"deep"`, or `"agent"` (default: `"simple"`)
- `config_overrides` — optional partial `ResearchConfig` to override strategy defaults (budget caps, stage toggles, model)

#### Streaming mode (NDJSON)

When the request includes `Accept: text/x-ndjson`, the endpoint streams real-time pipeline events as newline-delimited JSON, followed by the final result as the last line.

**Event types:**

| Event type | Fields | Meaning |
|---|---|---|
| `session_start` | `session_id`, `strategy` | Pipeline started |
| `step_start` | `stage`, `iteration` | A pipeline stage is beginning |
| `llm_call` | `purpose`, `duration_ms`, `model` | An LLM call completed |
| `retrieval` | `kb`, `results`, `top_score` | A vector search completed |
| `step_complete` | `stage`, `duration_ms`, `details` | A pipeline stage finished |
| `session_complete` | `session_id`, `total_ms`, `llm_calls`, `cost_usd` | Pipeline finished |
| `session_error` | `session_id`, `error` | Pipeline failed |
| `result` | Full `ResearchResult` fields | Final result (last line) |

#### Standard mode (JSON)

Without the `Accept: text/x-ndjson` header, the endpoint returns a single JSON `ResearchResult`:

```json
{
  "session_id": "uuid",
  "strategy": "deep",
  "original_query": "...",
  "context": "formatted context string for LLM injection",
  "chunks": [{ "content": "...", "source_file": "...", "kb_name": "...", "score": 0.87, ... }],
  "reasoning_trace": "Step-by-step reasoning...",
  "metrics": {
    "total_duration_ms": 5420,
    "iterations": 1,
    "llm_calls": 4,
    "retrieval_calls": 6,
    "chunks_retrieved": 12,
    "chunks_used": 5,
    "prompt_tokens": 3200,
    "completion_tokens": 1800,
    "estimated_cost_usd": 0.012
  },
  "audit": { "session_id": "...", "steps": [...] }
}
```

### List Research Sessions

```
GET /api/web/kb/research/sessions?limit=20&offset=0&strategy=deep&consumer_type=playground&consumer_id=...
```

Returns past research sessions. All query params are optional.

**Response:**
```json
{
  "sessions": [{ "session_id": "...", "original_query": "...", "config": { "strategy": "deep", ... }, "status": "completed", "created_at": "..." }],
  "total": 42
}
```

### Get Research Session

```
GET /api/web/kb/research/sessions/:id
```

Returns the full research session with all steps, LLM call records, and retrieval records.

**Response:** `{ "session": { ... } }`

### Run Research Pipeline (Worker)

```
POST /api/worker/kb/research
```

Worker-facing research endpoint. Same as the web endpoint but with `consumer` instead of `owner`.

**Body:**
```json
{
  "query": "how does the auth module work",
  "scopes": ["create_job", "all"],
  "strategy": "deep",
  "consumer": { "type": "worker_job", "id": "task-uuid" }
}
```

Supports both `Accept: text/x-ndjson` (streaming) and standard JSON responses. JSON response returns a flat object:

```json
{
  "context": "...",
  "chunks": [...],
  "metrics": { ... },
  "session_id": "..."
}
```

---

## RAPTOR Endpoints (`/api/web/kb`)

### Build RAPTOR Tree

```
POST /api/web/kb/:id/raptor/build
```

Triggers an asynchronous RAPTOR tree build for the specified knowledge base. Returns immediately; build runs in the background.

**Body (optional):**
```json
{
  "config": {
    "target_cluster_size": 8,
    "min_cluster_size": 5,
    "max_levels": 4,
    "summary_model": "gpt-4.1-mini",
    "max_summary_input_tokens": 4000
  }
}
```

**Response (200):** `{ "ok": true, "message": "RAPTOR build started" }`

### Get RAPTOR Status

```
GET /api/web/kb/:id/raptor/status
```

Returns the current RAPTOR build status for a knowledge base.

**Response:**
```json
{
  "status": {
    "built": true,
    "levels": 3,
    "nodes_per_level": { "1": 24, "2": 5, "3": 1 },
    "total_nodes": 30,
    "last_built": "2026-03-04T...",
    "build_duration_ms": 45000
  }
}
```

### Get RAPTOR Tree Nodes

```
GET /api/web/kb/:id/raptor/tree
```

Returns all RAPTOR tree nodes (level > 0) for visualization. Leaf-level (level 0) chunks are not included.

**Response:**
```json
{
  "nodes": [
    {
      "id": "uuid",
      "level": 1,
      "children_ids": ["child-uuid-1", "child-uuid-2"],
      "content": "Summary of clustered chunks...",
      "source_file": "docs/auth.md",
      "section": "Authentication"
    }
  ]
}
```

---

## GitHub Hub Endpoints (`/api/web/github`)

### List PRs (Cached)

```
GET /api/web/github/prs?scope=team&repo=acme/api&state=open&sort=updated&order=desc&limit=50&offset=0
```

Returns PRs from the MongoDB cache (populated by the GitHub sync engine). See [GITHUB_HUB.md](GITHUB_HUB.md#rest-api) for details.

**Query params:**
- `scope` — `me`, `team`, `org` (default: the saved `default_scope`, else `me`)
- `team` — team for `scope=team` (default: the saved team, else `SOS_GITHUB_TEAM_SLUG`)
- `state` — `open` (default), `merged`, `closed`, `all`
- `author` — one login; replaces the scope filter
- `repo` — full `owner/repo`
- `sort` — `updated` (default), `created`, `title`, `author`, `repo`, `state`, `size` (additions + deletions), `reviews` (review count)
- `order` — `desc` (default) or `asc`
- `limit` / `offset` — default 50 / 0

`me` uses the username from Settings or `SOS_GITHUB_USERNAME`, else the login of the token's owner. If `me` has no username, or `team` has no team, the response has no PRs and `needs` is `"username"` or `"team"`.

**Response:**
```json
{
  "prs": [{ "_id": "acme/api#42", "number": 42, "title": "Fix auth", "repo": "acme/api", "author": "octocat", "state": "open", "linked_job_task_id": "abc123", ... }],
  "total": 150,
  "scope": "team",
  "data_source": "partial-cache",
  "backfill_progress": { "completed": 10, "total": 14, "percentage": 71 }
}
```

Each PR is the stored document; `linked_job_task_id` is set when one of the 200 most recent jobs has the PR in its `pr_urls`. `data_source` is `cache` only when every backfill chunk is complete.

### Get Contributions

```
GET /api/web/github/contributions?scope=team&range=30d
```

Returns daily contribution counts from `github_contributions`, summed for the window: a summary, a time series and, for team and org scopes, a leaderboard. `commits` and `review_comments` are always 0. See [GITHUB_HUB.md](GITHUB_HUB.md#analytics-and-contribution-metrics) for what each field counts.

**Query params:**
- `scope` — `me`, `team`, `org` (default: the saved `default_scope`, else `me`); `team` as for PRs
- `range` — `Nd`, `Nm` (30-day months) or `Ny` (365 days), e.g. `7d`, `90d`, `1y`; anything else means 30 days (default: the saved `contribution_range`, else `30d`)
- `login` — one GitHub user; replaces the scope and turns off the leaderboard
- `start` / `end` — explicit dates, both required (override `range`)
- `group_by` — `day` (`%Y-%m-%d`), `week` (`%Y-%U`, Sunday-based weeks; the default), `month` (`%Y-%m`)

**Response:**
```json
{
  "summary": { "prs_opened": 15, "prs_merged": 12, "prs_closed": 1, "reviews_submitted": 24, "review_comments": 0, "commits": 0, "additions": 5000, "deletions": 2000, "repos_touched": ["acme/api", "acme/web"] },
  "data_points": [{ "period": "2026-47", "prs_merged": 2, "reviews_submitted": 3, "commits": 0, "additions": 800, "deletions": 200 }],
  "leaderboard": [{ "login": "octocat", "avatar_url": "...", "name": "The Octocat", "prs_merged": 5, "reviews_submitted": 10, "additions": 2000, "deletions": 500, "repos_touched": ["acme/api"] }],
  "leaderboard_totals": { "prs_merged": 12, "reviews_submitted": 24, "additions": 5000, "deletions": 2000, "unique_repos": 2, "member_count": 4 },
  "data_source": "cache",
  "scope": "team",
  "range": "30d"
}
```

`scope` and `range` are the ones applied. Scopes that can't be applied set `needs`, as for PRs, and return empty results.

### List Teams

```
GET /api/web/github/teams
```

Returns cached org teams, sorted by name.

**Response:** `{ "teams": [{ "_id": "acme/platform", "slug": "platform", "name": "Platform", "parent_slug": "engineering", "member_count": 12, ... }] }`

### List Team Members

```
GET /api/web/github/teams/:slug/members
```

Returns cached members of a team, sorted by login. Members of its child teams are included.

**Response:** `{ "members": [{ "_id": "octocat", "login": "octocat", "avatar_url": "...", "teams": ["platform", "engineering"] }] }`

### List Org Members

```
GET /api/web/github/members
```

Returns cached org members, sorted by login.

**Response:** `{ "members": [{ "_id": "octocat", "login": "octocat", "avatar_url": "...", "teams": [] }] }`

### Get Sync Status

```
GET /api/web/github/sync-status
```

Returns the sync engine's state, backfill progress, rate limits and cached counts. `enabled` means sync is switched on (which needs an org) and a token is set; `running` means the engine started and sync is on, so tasks will run. `rate_limit_blocked` appears only when the background REST budget or the search bucket is empty.

**Response:**
```json
{
  "enabled": true,
  "running": true,
  "active_task": { "type": "backfill-chunk", "started_at": "..." },
  "backfill": { "total_chunks": 14, "completed_chunks": 10, "failed_chunks": 1, "prs_total": 2847, "in_progress_chunk": "prs:acme:2026-02-23..2026-03-23", "oldest_data_available": "...", "newest_data_available": "..." },
  "rate_limit": { "rest": { "remaining": 4500, "limit": 5000, "resets_at": "..." }, "search": { "tokens_available": 28, "limit": 30 }, "backfill_budget_available": 3500 },
  "cached_counts": { "prs": 2911, "open_prs": 64, "members": 127, "teams": 9 },
  "hot_sync": { "last_run_at": "...", "next_run_at": "...", "interval_seconds": 900 },
  "warm_sync": { "last_run_at": "...", "next_run_at": "...", "interval_seconds": 3600 }
}
```

### Get Sync Log

```
GET /api/web/github/sync-log?limit=50
```

Returns stored sync log entries, newest first. Query params: `limit` (default 100), `since` (ISO date), `category` (`hot_sync`, `backfill`, `org_sync`, `contribution_sync`). `debug` entries are never stored.

**Response:** `{ "entries": [{ "ts": "...", "level": "info", "category": "hot_sync", "message": "Hot sync (incremental): 5 PRs, 5 enriched in 8123ms", "details": { "items_fetched": 5, "duration_ms": 8123 } }] }`

### Subscribe to Sync Log (SSE)

```
GET /api/web/github/sync-log/stream
```

Server-Sent Events stream of new sync log entries as they occur, `debug` included. There is no replay; fetch `/sync-log` for history. A `: keepalive` comment is sent every 15 s. `EventSource` can't send headers, so the token may be passed as `?token=`, which is accepted only on GET requests that accept `text/event-stream`.

**Events:** unnamed `message` events, `data: { "ts": "...", "level": "info", "category": "backfill", "message": "..." }`

### Get Sync Chunks

```
GET /api/web/github/sync-chunks
```

Returns the org's backfill chunks for the timeline, oldest first. `status` is `pending`, `in_progress`, `complete`, `partial` (some days were over GitHub's 1,000-result search cap; `error` names them) or `failed`.

**Response:**
```json
{
  "chunks": [{ "id": "prs:acme:2025-12-01..2025-12-29", "start": "2025-12-01", "end": "2025-12-29", "status": "complete", "total_items": 42, "attempt": 1, "completed_at": "..." }]
}
```

### Trigger Sync Task

```
POST /api/web/github/sync/trigger
```

Manually triggers a specific sync task to run immediately. `backfill` also resets failed and stuck chunks to `pending`.

**Body:** `{ "scope": "prs" }` (one of: `prs`, `backfill`, `teams`, `contributions`)

**Response (200):** `{ "ok": true, "triggered": "prs" }`

**Response (400):** `{ "error": "Unknown scope: <scope>" }`

**Response (409):** sync isn't running (no token, no org, or background sync switched off), so nothing would run the task.

### Get GitHub Settings

```
GET /api/web/github/settings
```

Returns the current GitHub Hub settings (merged from DB + env + defaults), the saved overrides, and token status. Each call checks the token with one `GET /user` request; the token itself is never returned. If no username is set, `resolved.username` shows the token owner's login.

**Response:**
```json
{
  "resolved": {
    "org": "acme",
    "team_slug": "platform",
    "username": "octocat",
    "history_days": 365,
    "default_scope": "team",
    "contribution_range": "30d",
    "sync_enabled": true,
    "hot_interval_seconds": 900,
    "warm_interval_seconds": 3600
  },
  "db_overrides": { ... },
  "token": {
    "configured": true,
    "valid": true,
    "scopes": ["repo", "read:org"]
  }
}
```

### Update GitHub Settings

```
POST /api/web/github/settings
```

Saves GitHub Hub settings to MongoDB. Only `org`, `team_slug`, `username`, `history_days`, `default_scope`, `contribution_range` and `sync_enabled` are stored; other keys are ignored, and values aren't type-checked. Clears the config cache, so requests see the new values at once, and starts sync if it wasn't running and now can (for example, an org was just set). Switching sync off idles the engine at its next task. `history_days` takes effect at the next restart.

**Body:**
```json
{
  "org": "acme",
  "team_slug": "platform",
  "sync_enabled": true,
  "history_days": 365,
  "default_scope": "team",
  "contribution_range": "30d"
}
```

**Response (200):** `{ "ok": true }`

> **Note:** Token validation is included in the `GET /api/web/github/settings` response (see `token` field above). There is no separate token-status endpoint.

---

## Memory System Endpoints (`/api/web/memory`)

### Get Memory Stats

```
GET /api/web/memory/stats
```

Returns aggregate statistics about the memory system.

**Response:**
```json
{
  "total_memories": 42,
  "active_memories": 38,
  "invalidated_memories": 4,
  "total_episodes": 156,
  "memories_by_type": { "fact": 30, "reflection": 7, "user_profile": 1 },
  "last_extraction_at": "2026-03-17T...",
  "last_reflection_at": "2026-03-16T..."
}
```

### List Memories

```
GET /api/web/memory/memories?type=fact&limit=50&offset=0&tag=code_style
```

All query params are optional. Only active (non-invalidated) memories are returned by default.

**Query params:**
- `type` — filter by memory type: `fact`, `reflection`, or `user_profile`
- `limit` (default: 50, max: 100)
- `offset` (default: 0)
- `tag` — filter to memories containing this tag
- `include_invalidated` — `true` to include invalidated memories as well

**Response:**
```json
{
  "memories": [{ "memory_id": "...", "memory_type": "fact", "content": "...", "importance": 0.7, ... }],
  "total": 30
}
```

### Get Memory

```
GET /api/web/memory/memories/:memory_id
```

Returns a single memory note and its linked memories.

**Response:**
```json
{
  "memory": { "memory_id": "...", "content": "...", "linked_memory_ids": ["..."], ... },
  "linked": [{ "memory_id": "...", "content": "...", ... }]
}
```

**Response (404):** `{ "error": "Memory not found" }`

### Search Memories

```
POST /api/web/memory/search
```

Hybrid search combining vector similarity, keyword matching, recency, importance, and access frequency via Reciprocal Rank Fusion.

**Body:**
```json
{
  "query": "TypeScript configuration preferences",
  "owner": "global",
  "memory_types": ["fact", "reflection"],
  "tags": ["code_style"],
  "limit": 10,
  "min_score": 0.3,
  "include_invalidated": false
}
```

Only `query` is required. All other fields are optional.

**Response:**
```json
{
  "results": [{
    "memory": { "memory_id": "...", "content": "...", ... },
    "score": 0.82,
    "similarity_score": 0.75,
    "keyword_score": 0.6,
    "recency_score": 0.95,
    "importance_score": 0.7,
    "access_score": 0.3
  }]
}
```

### Trigger Reflection

```
POST /api/web/memory/reflect
```

Manually triggers the reflection pipeline (Pipeline D) for an owner. Clusters recent episodes, generates higher-level insights, and updates the user profile. Unlike the scheduled run, it reviews the latest 200 episodes whether or not an earlier run saw them; it still needs at least `reflection_min_episodes` of them, and does nothing while reflection is disabled.

**Body (optional):** `{ "owner": "global" }`

**Response:**
```json
{
  "result": {
    "episodes_reviewed": 25,
    "clusters_found": 4,
    "reflections_created": 3,
    "profile_updated": true
  }
}
```

### Invalidate Memory

```
DELETE /api/web/memory/memories/:memory_id
```

Soft-deletes a memory by setting `invalidated_at`. The memory is **not** physically deleted — it remains in the database but is excluded from search results and context injection.

**Response (200):** `{ "ok": true }`
**Response (404):** `{ "error": "Memory not found" }`

### Edit Memory

```
PUT /api/web/memory/memories/:memory_id
```

Manually edit a memory's content, importance, or tags. If content or tags change, the memory is re-embedded in both the vector store and FTS index.

**Body:** Partial update — any of: `content`, `importance`, `tags`.

```json
{
  "content": "The user prefers TypeScript strict mode with noImplicitAny",
  "importance": 0.8,
  "tags": ["code_style", "typescript"]
}
```

**Response:** `{ "memory": { ... } }` (the updated memory)
**Response (404):** `{ "error": "Memory not found" }`

### Get User Profile

```
GET /api/web/memory/profile?owner=global
```

Returns the synthesized user profile memory note, or `null` if no profile exists yet.

**Query params:**
- `owner` (optional) — filter to a specific owner

**Response:** `{ "profile": { "memory_id": "...", "memory_type": "user_profile", "content": "...", ... } }`
**Response (no profile):** `{ "profile": null }`

### List Episodes

```
GET /api/web/memory/episodes?limit=50&offset=0&action=chat
```

Lists interaction episodes (records of user interactions across all platforms).

**Query params:**
- `limit` (default: 50, max: 100)
- `offset` (default: 0)
- `action` — filter by routed action (e.g., `chat`, `create_job`, `kb_search`)

**Response:**
```json
{
  "episodes": [{ "episode_id": "...", "user_message": "...", "routed_action": "chat", "signals": [...], ... }],
  "total": 156
}
```

### Get Episode

```
GET /api/web/memory/episodes/:episode_id
```

Returns a single episode and the memory notes extracted from it.

**Response:**
```json
{
  "episode": { "episode_id": "...", "user_message": "...", "extraction_status": "extracted", ... },
  "memories": [{ "memory_id": "...", "content": "...", ... }]
}
```

**Response (404):** `{ "error": "Episode not found" }`

### Get Memory Config

```
GET /api/web/memory/config
```

Returns the current effective memory configuration (env var defaults merged with any persisted MongoDB overrides).

**Response:**
```json
{
  "config": {
    "enabled": true,
    "extraction_model": "gpt-4.1-mini",
    "retrieval_max_memories": 8,
    "retrieval_max_tokens": 1500,
    "weight_similarity": 0.45,
    "weight_recency": 0.20,
    "weight_importance": 0.20,
    "weight_access": 0.15,
    "reflection_enabled": true,
    "reflection_interval_hours": 24,
    ...
  }
}
```

### Update Memory Config

```
PUT /api/web/memory/config
```

Persists partial config overrides to MongoDB. Merged with env var defaults at read time.

**Body:** Partial `MemoryConfig` — any subset of fields.

```json
{
  "retrieval_max_memories": 12,
  "reflection_enabled": false,
  "weight_similarity": 0.5
}
```

**Response:** `{ "config": { ... } }` (the full effective config after merge)

### Reset Memory Config

```
DELETE /api/web/memory/config
```

Deletes every persisted override, so the env var defaults apply again, and applies the result immediately.

**Response:** `{ "config": { ... } }` (the env-default config)

---

## Job Document Schema

```typescript
interface JobDoc {
  _id?: ObjectId;
  task_id: string;                    // UUID, unique
  job_type?: "create" | "respond_to_pr_comments" | "self_review_pr" | "add_pr_review_comments";  // default: "create"
  source: {
    type: "slack_app_mention" | "discord_mention" | "web_create";
    event_id?: string;                // Slack/Discord event ID (unique when present)
  };
  requested_by: string;               // Slack user ID or username
  slack_requester?: string;           // Original Slack user (when job owner differs)
  status: "QUEUED" | "BLOCKED" | "PLANNING" | "PENDING_CONFIRMATION" | "RUNNING"
         | "FIXING_CI" | "WAITING_FOR_APPROVAL"
         | "DONE" | "FAILED" | "CANCELED" | "DELETED";
  created_at: Date;
  updated_at: Date;

  slack?: {
    channel_id?: string;
    thread_ts?: string;
    message_ts?: string;
    permalink?: string;
  };

  discord?: {
    channel_id?: string;
    thread_id?: string;
    message_id?: string;
    guild_id?: string;
  };
  discord_requester?: string;         // Original Discord user (when job owner differs)

  title?: string;                     // LLM-generated job title
  task_text: string;
  repo_hint?: string;
  pr_url?: string;                    // For respond_to_pr_comments / self_review_pr / add_pr_review_comments jobs
  test_level?: "fast" | "full" | "none";
  ci_fix_enabled?: boolean;
  reviewers?: string[];
  needs_plan?: boolean;               // If true, run planning phase before execution
  plan?: {                            // Generated plan from planning phase
    summary: string;
    generated_at: Date;
    model?: string;
    input_tokens?: number;
    output_tokens?: number;
    cost_usd?: number;
  };
  custom_instructions?: string;       // Custom instructions injected into Claude prompt

  // Lease
  claimed_by?: string;                // worker node ID
  lease_expires_at?: Date;
  heartbeat_at?: Date;
  attempt?: number;
  not_before?: Date;                  // Requeue backoff — don't claim before this time
  run_started_at?: Date;
  run_ended_at?: Date;

  // Outputs
  repos_resolved?: string[];
  branch_name?: string;
  worktree_slot?: string;             // Which worktree slot was used
  pr_urls?: string[];
  ci?: { provider?: string; runs?: CIRun[] };
  result_summary?: string;
  error?: { code?: string; message: string; details?: any };

  // Attachments (files from Slack thread)
  attachments?: Array<{
    file_id: string;
    filename: string;
    mimetype: string;
    size_bytes: number;
    base64: string;
  }>;

  // Events (append-only log)
  events?: Array<{
    at: Date;
    node_id?: string;
    type: string;
    payload?: any;  // truncated to 10KB
  }>;

  // Metrics
  metrics?: {
    durations?: { total_ms?, claude_code_ms?, ci_wait_ms?, ... };
    claude?: {
      sessions?: Array<{
        phase: "plan" | "code" | "review" | "fix" | "respond_comments" | "summary";
        model?: string;
        input_tokens?: number;
        output_tokens?: number;
        duration_ms?: number;
        cost_usd?: number;
      }>;
      total_input_tokens?: number;
      total_output_tokens?: number;
      total_cost_usd?: number;
    };
  };

  // Linking
  parent_task_id?: string;            // set on retry

  // Per-PR queue: this job is blocked until the referenced job finishes
  blocked_by?: string;
}
```
