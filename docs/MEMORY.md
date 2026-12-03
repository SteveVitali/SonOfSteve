# Memory

Long-term memory lets Steve remember what the owner has told it across conversations. Each owner interaction in chat is recorded as an **episode**. Background pipelines turn episodes into **facts**, link related facts, collect feedback **signals**, distill **reflections**, and keep one **user profile** per owner. On later messages, a hybrid search picks the relevant memories, and they go into the routing prompt (and into job prompts when that is turned on) as data, not instructions.

Memory needs an OpenAI-compatible provider for embeddings and chat completions: `OPENAI_API_KEY`, or both `SOS_EMBEDDING_API_KEY` and `SOS_RESEARCH_LLM_API_KEY` ([`capabilities.ts`](../src/shared/capabilities.ts)). Without them the stores are never opened, nothing is recorded, `POST` memory routes answer 503, and the Memory page explains why. Whether memory is switched on is a separate setting (`SOS_MEMORY_ENABLED`, or the switch on Memory → Config). Storage is local: three MongoDB collections plus a directory of LanceDB tables and SQLite files.

How memories are combined with knowledge-base results into one prompt block (normalization, reranking, the shared token budget) is described in [CONTEXT_ASSEMBLY.md](CONTEXT_ASSEMBLY.md). This document covers everything up to the point where memory hands its results over.

## Overview

### Data flow

```mermaid
flowchart LR
  S["Slack mention<br/>from the owner"] --> A
  D["Discord mention<br/>from the owner"] --> A
  W["Web chat message"] --> A
  A["Record episode<br/>no LLM"] -->|fire and forget| B["Fact extraction<br/>1 LLM call"]
  B -->|each ADD or UPDATE| E["Evolution<br/>0-1 LLM call"]
  T1(["every 2 min"]) --> C["Signal collection<br/>no LLM"]
  T2(["every 15 min,<br/>or POST /reflect"]) --> R["Reflection<br/>1 LLM call per cluster"]
  R --> P["Profile synthesis<br/>1 LLM call"]
  C --> EP[("interaction_episodes")]
  A --> EP
  B --> M[("memories<br/>+ LanceDB + FTS5")]
  E --> M
  R --> M
  P --> M
  M --> Q["Hybrid search<br/>and profile lookup"]
  Q --> X["Routing and job prompts<br/>(CONTEXT_ASSEMBLY.md)"]
```

Recording runs once the command has executed, and the chat handlers don't wait for it. The five pipelines after it run in the background, so writing memory never delays a reply. Reading memory is on the hot path: for each trusted chat message, one embedding call, a LanceDB and an FTS5 query, up to 25 MongoDB note reads, and the profile lookup.

### Pipelines

The letters match the comments in the source files.

| | Pipeline | File | Trigger | LLM calls | Writes |
|---|---|---|---|---|---|
| A | Episode recording | [`episodeRecorder.ts`](../src/server/memory/pipelines/episodeRecorder.ts) | After each owner interaction | 0 | `interaction_episodes` |
| B | Fact extraction | [`factExtractor.ts`](../src/server/memory/pipelines/factExtractor.ts) | Right after A | 1 | `fact` notes and both indexes |
| C | Signal collection | [`signalCollector.ts`](../src/server/memory/pipelines/signalCollector.ts) | Timer, every 2 min | 0 | `signals` on episodes |
| D | Reflection | [`reflectionEngine.ts`](../src/server/memory/pipelines/reflectionEngine.ts) | Timer every 15 min (gated by interval), or `POST /reflect` | 1 per cluster | `reflection` notes |
| D | Profile synthesis | [`reflectionEngine.ts`](../src/server/memory/pipelines/reflectionEngine.ts) | End of each reflection run | 1 | the `user_profile` note |
| E | Evolution | [`memoryEvolver.ts`](../src/server/memory/pipelines/memoryEvolver.ts) | After each ADD or UPDATE in B | 0–1 | links, and neighbors' context, keywords and tags |

### Source files

| File | Role |
|---|---|
| [`memoryService.ts`](../src/server/memory/memoryService.ts) | Startup, shutdown, timers, `onInteractionComplete`, the active config, the legacy read path |
| [`memoryConfig.ts`](../src/server/memory/memoryConfig.ts) | Env defaults |
| [`memoryConfigStore.ts`](../src/server/memory/memoryConfigStore.ts) | Overrides saved from the web UI, validation, reset |
| [`memoryOwner.ts`](../src/server/memory/memoryOwner.ts) | Whose memory a request or job uses |
| [`memoryRepo.ts`](../src/server/memory/memoryRepo.ts), [`episodeRepo.ts`](../src/server/memory/episodeRepo.ts) | MongoDB access and indexes |
| [`memoryVectorStore.ts`](../src/server/memory/memoryVectorStore.ts), [`memoryFtsStore.ts`](../src/server/memory/memoryFtsStore.ts) | Per-owner LanceDB table and SQLite FTS5 file |
| [`memorySearch.ts`](../src/server/memory/memorySearch.ts) | Hybrid search and composite scoring |
| [`contextBuilder.ts`](../src/server/memory/contextBuilder.ts) | `{MEMORY_CONTEXT}` (legacy) and `{USER_CONTEXT}` |
| [`prompts.ts`](../src/server/memory/prompts.ts) | The LLM prompts |
| [`memoryUtils.ts`](../src/server/memory/memoryUtils.ts) | Distance to similarity, the memory LLM client, embedding text |
| [`memoryRoutes.ts`](../src/server/memory/memoryRoutes.ts) | `/api/web/memory/*` |
| [`memoryTypes.ts`](../src/shared/memoryTypes.ts) | Types shared with the UI |
| [`src/ui/src/components/memory/`](../src/ui/src/components/memory/) | The Memory page |

## Owners

Every episode and memory belongs to one owner ID, and every read and write is scoped to it. The owner IDs come from server config, never from a request ([`memoryOwner.ts`](../src/server/memory/memoryOwner.ts)):

- `ownerIds(config)` is the distinct, non-empty list of the Slack owner and the Discord owner, or `["owner"]` when neither is set (web-only installs).
- `primaryOwnerId(config)` is the first of those.
- The Slack owner is `SOS_SLACK_JOB_OWNER`, else `SOS_REQUESTED_BY_SLACK_USER`, else `SOS_OWNER_ID`. The Discord owner is `SOS_DISCORD_JOB_OWNER`, else `SOS_OWNER_ID` ([`owner.ts`](../src/shared/owner.ts)).

| Path | Writes under | Reads under |
|---|---|---|
| Slack | The Slack owner ID, and only for the owner's own messages | The sender's Slack ID, for trusted senders |
| Discord | The Discord owner ID, and only for the owner's own messages | The sender's Discord ID, for trusted senders |
| Web chat | `primaryOwnerId` | `primaryOwnerId` |
| Jobs | Nothing | `memoryOwnerForJob(jobRequester(job))` |
| Web API and UI | Edits keep each note's owner | `owner` parameter if it is one of `ownerIds`, else 400; `primaryOwnerId` when omitted |

**Jobs.** A job's `requested_by` is the queue every job shares (`SOS_OWNER_ID`, else a platform owner variable, else `owner`), not a person, so memory never keys on it (AGENTS.md rule 5). The worker sends `jobRequester(job)`, which is `slack_requester`, else `discord_requester`, else `requested_by`. The server maps that through `memoryOwnerForJob`: when it equals the queue ID (a web or scheduled job with no chat requester), it reads the primary owner's memory; otherwise it reads that requester's own memory ([`contextRoutes.ts`](../src/server/context/contextRoutes.ts)).

**Allowed users and everyone else.** Trusted senders who aren't the owner read under their own ID, a store nothing writes to, so they get no memory. Untrusted senders get no memory context at all: the router empties `{CONTEXT}`, `{MEMORY_CONTEXT}`, `{KB_CONTEXT}` and `{USER_CONTEXT}` for them ([`messageRouter.ts`](../src/server/slack/messageRouter.ts)).

**Split stores.** When the Slack and Discord owner IDs differ (for example, `SOS_SLACK_JOB_OWNER` and `SOS_DISCORD_JOB_OWNER` set to different users), the owner's memory is two independent stores, each with its own episodes, facts, reflections and profile. Slack and web chat use the Slack ID; Discord uses the Discord ID. Setting only `SOS_OWNER_ID` gives one store.

## Episodes

An episode is one owner interaction: the message, what the router decided, and a summary of the reply. Recording costs no LLM call ([`episodeRecorder.ts`](../src/server/memory/pipelines/episodeRecorder.ts)).

**Where episodes come from.** Only three handlers call `onInteractionComplete`:

| Source | Recorded when | Response stored |
|---|---|---|
| Slack ([`slack/eventHandlers.ts`](../src/server/slack/eventHandlers.ts)) | An `app_mention` from the Slack owner, after the command runs and before the reply is posted | The reply, cut to 500 chars; empty for `no_op` |
| Discord ([`discord/eventHandlers.ts`](../src/server/discord/eventHandlers.ts)) | A message mentioning the bot, from the Discord owner | Same as Slack |
| Web chat ([`chat/chatRoutes.ts`](../src/server/chat/chatRoutes.ts)) | Every `POST /api/web/chats/:id/messages`, under `primaryOwnerId` (the web UI is the owner) | The reply as Markdown, cut to 500 chars |

Nothing is recorded for messages from anyone else, mentions that fail the access check or hit the rate limit, empty mentions (on Discord, only outside a thread; an empty mention in a thread is routed and recorded with an empty message), or messages whose routing or command throws. The Research tab, job events, GitHub sync and PR comments are not recorded either; job outcomes reach memory only as signals on the episode that created the job. Recording is skipped while memory is switched off or the stores aren't open.

**What is stored.**

```typescript
interface InteractionEpisode {
  episode_id: string;              // UUID v4
  owner: string;
  source: "slack" | "discord" | "web_chat" | "system";
  source_ref: {
    conversation_id?: string;      // web chat
    thread_ts?: string;            // Slack (thread_ts, else the message ts)
    channel_id?: string;           // Slack and Discord
    thread_id?: string;            // Discord
    message_id?: string;           // Discord
  };
  user_message: string;            // full text, not truncated
  routed_action: string;           // "chat", "create_job", "kb_search", "no_op", ...
  action_args_summary: string;     // JSON, at most 200 chars
  response_summary: string;        // at most 500 chars
  task_id?: string;                // when the action created a job
  research_session_id?: string;    // never set
  signals: OutcomeSignal[];        // filled by Pipeline C
  timestamp: Date;
  signal_collected_at?: Date;
  extraction_status: "pending" | "extracted" | "skipped";
  extracted_memory_ids: string[];
}
```

`action_args_summary` is the action arguments as JSON with the top-level keys `api_key`, `token`, `password`, `secret` and `base64` replaced by `[REDACTED]`, then cut to 200 characters with a trailing `…`. Nested keys aren't masked. `user_message` is stored whole and is not passed through [`redact.ts`](../src/shared/redact.ts).

After the insert, `onInteractionComplete` starts fact extraction without waiting for it.

## Fact extraction

Pipeline B turns an episode into facts in the style of Mem0: it extracts candidate facts and, in the same LLM call, decides for each one whether it is new (ADD), refines a stored memory (UPDATE), contradicts one (DELETE) or is already known (NOOP) ([`factExtractor.ts`](../src/server/memory/pipelines/factExtractor.ts)).

**Steps.**

1. **Filter** (`shouldExtract`). The episode is marked `skipped` if its routed action is in `extraction_skip_actions` (default `no_op`), if the message is shorter than 10 characters, or if the action is one of `job_status`, `cancel_job`, `retry_job`, `list_jobs`. The code would keep those four when the episode carries a `correction` or `gratitude` signal, but extraction runs right after recording, before any signal exists, so they are always skipped. Everything else is extracted.
2. **Prior context.** Up to 5 earlier episodes from the same thread, found among the owner's 50 latest: same `thread_ts` (Slack), else same `conversation_id` (web chat), else same `channel_id` (Discord). They are put in chronological order, with each message and reply cut to 200 characters.
3. **Candidate memories.** The user message is embedded and the owner's LanceDB table is searched for the 5 nearest notes. Notes with cosine similarity ≥ 0.5 that aren't invalidated become candidates. This runs once per episode, on the user message, with no keyword search and no type filter, so a reflection or the profile can be a candidate.
4. **One LLM call** with the batched extraction prompt ([Prompts](#prompts)), in JSON mode. The response must be `{ "operations": [...] }`; anything else counts as no operations.
5. **Execute** each operation in order:
   - **Guard.** An UPDATE or DELETE whose `target_memory_id` isn't one of the candidates owned by the episode's owner is skipped and logged. A hallucinated or injected ID can't touch other memories.
   - **ADD** creates a `fact` note. Content, keywords, tags and importance come from the LLM. `context` is the template `Extracted from <source> interaction (<action>)`, confidence is 0.8, and `source_episodes` is this episode. The note is inserted into MongoDB, then embedded and upserted into LanceDB and the FTS index. Evolution starts in the background.
   - **UPDATE** sets content to `updated_content`, else `content`. Keywords and tags are replaced only if the LLM returned non-empty lists. Importance becomes `max(old, new)`, `context` is unchanged, and the episode is appended to `source_episodes`. The note is re-embedded, upserted into LanceDB, and its FTS row is deleted and reinserted. Evolution starts in the background.
   - **DELETE** invalidates the note (soft delete; see [Invalidation](#invalidation)).
   - **NOOP**, an unknown operation, or an operation that throws is counted as skipped; the rest still run.
6. The episode becomes `extracted`, with `extracted_memory_ids` set to the IDs added or updated.

```typescript
interface ExtractionOperation {
  content: string;
  importance: number;
  keywords: string[];
  tags: string[];
  operation: "ADD" | "UPDATE" | "DELETE" | "NOOP";
  target_memory_id: string | null;
  updated_content: string | null;
  reason: string;                  // logged for DELETE
}
```

**Failure modes.**

- The LLM call fails, times out or returns unparseable JSON: the episode is marked `extracted` with no memories and is not retried.
- Embedding the user message fails: there are no candidates, and the LLM sees `(none)`, so it can only ADD.
- Embedding a new note fails: the note exists in MongoDB but is in neither index, so search can't find it until it is updated or edited.
- An exception before the status update (a MongoDB error, for example) leaves the episode `pending`.

**Settings.**

| Setting | Default | Effect |
|---|---|---|
| `extraction_skip_actions` | `["no_op"]` | Routed actions never extracted |
| `extraction_max_facts_per_call` | 5 | Written into the prompt ("Extract 0–5 facts"). The code doesn't cap the number of operations it executes. |
| `extraction_min_turns` | 1 | Not read anywhere |
| Model | `memory` role | See [Keys, endpoints and models](#keys-endpoints-and-models) |

**Cost.** One embedding call for the candidates, one LLM call, one embedding call per ADD or UPDATE, plus evolution for each of those.

## Signal collection

Pipeline C looks at what happened after an episode and records implicit feedback as signals, with no LLM call ([`signalCollector.ts`](../src/server/memory/pipelines/signalCollector.ts)).

**Steps.**

1. A timer runs every 2 minutes ([`memoryService.ts`](../src/server/memory/memoryService.ts)) and does nothing while memory is off.
2. Each pass reads the 100 latest episodes across all owners and processes those with no `signal_collected_at` that are older than `signal_delay_ms` (5 minutes).
3. Every episode processed without an error gets `signal_collected_at`, even when no signal was found. Each episode is therefore looked at once, about 5 to 7 minutes after it was recorded.
4. **Job outcome.** If the episode has a `task_id`, the job's status at that moment decides: `DONE` gives `job_completed`, `FAILED` gives `job_failed` with the first 100 characters of the error, and any other status gives nothing.
5. **Next message.** For web chat, the first user message in the conversation after the episode. For Slack and Discord, the next recorded episode from the same owner (among their 50 latest) with the same `thread_ts`, else the same `channel_id`, else the same `thread_id`. A follow-up that doesn't mention the bot is never recorded, so it can't be seen.
6. **No next message:** `no_response` only if at least `signal_no_response_timeout_ms` (30 minutes) has passed. On the single pass that is rarely true.
7. **Next message found:** `continuation`, plus any of the following.

| Signal | Detection | Strength |
|---|---|---|
| `continuation` | A next message exists | +0.2 |
| `gratitude` | `/\b(thanks\|thank you\|perfect\|exactly\|great\|awesome)\b/i` on the next message | +0.8 |
| `correction` | `/(?:\bno[,.]\|\bnope\b\|\bwrong\b\|\bincorrect\b\|\bthat's not\b\|\bactually[,.]\|\bnot what I meant\b\|\bnot right\b)/i`; `details` keeps 200 chars of the next message | −0.6 |
| `rephrase` | Cosine similarity of the two messages' embeddings > 0.8 | −0.4 |
| `follow_up_deeper` | Similarity 0.5–0.8 and the next message is longer | +0.4 |
| `topic_change` | Similarity < 0.3 | 0.0 |
| `no_response` | No next message after the timeout | −0.1 |
| `job_completed` | Linked job is `DONE` | +1.0 |
| `job_failed` | Linked job is `FAILED` | −0.5 |

"no" and "actually" count as corrections only when followed by `,` or `.`. Similarities from 0.3 to 0.5 (and 0.5 to 0.8 with a shorter follow-up) give no embedding signal. If the embedding call fails, the regex and job signals are still stored.

**Where signals go.** They are shown on the Episodes page, and reflection passes them to the LLM as `type(strength)` next to each episode. They don't change importance, scoring or extraction.

**Settings.** `signal_delay_ms` (300000) and `signal_no_response_timeout_ms` (1800000). The 2-minute timer, the 100-episode window and the 50-episode follow-up window are constants.

**Cost.** At most one embedding call (two texts) per episode with a follow-up, one job lookup when there is a task ID, and one conversation read (web) or 50-episode read (Slack, Discord).

## Reflection and consolidation

Pipeline D groups recent episodes by topic and asks the LLM for higher-level insights, stored as `reflection` notes, in the spirit of Generative Agents. Each run ends with [profile synthesis](#profile-synthesis) ([`reflectionEngine.ts`](../src/server/memory/pipelines/reflectionEngine.ts)).

**Triggers.**

- **Scheduler.** Every 15 minutes, while memory is on, the stores are open and `reflection_enabled` is true. Owners are the distinct owners of the 50 latest episodes across all owners. An owner is skipped if their last run was less than `reflection_interval_hours` (24) ago, or if they have fewer than `reflection_min_episodes` (10) episodes in total. Otherwise the run starts in scheduled mode.
- **Manual.** `POST /api/web/memory/reflect` (Run Reflection on the dashboard, Regenerate Profile on the Profile page) runs in manual mode right away, whatever the interval.

**Steps** (`runReflection`).

1. Return zeros if `reflection_enabled` is false.
2. Load the owner's 200 latest episodes. Scheduled mode keeps those newer than the checkpoint; manual mode keeps all 200, whether or not an earlier run saw them.
3. If fewer than `reflection_min_episodes` remain, return without writing the checkpoint.
4. Embed every episode's user message in one batch. If that fails, return without writing the checkpoint; the scheduler tries again 15 minutes later.
5. **Cluster** in one pass over the episodes, newest first: each episode joins the cluster whose centroid is most similar if the cosine similarity is ≥ 0.6, and that centroid becomes the mean of its members; otherwise it starts a new cluster.
6. For each cluster of at least 3 episodes:
   - Search memories with the cluster's first (newest) user message, types `fact` and `reflection`, limit 5. These are prompt input only, and the search increments their access counts.
   - One LLM call with the reflection prompt, in JSON mode, for 1–3 reflections. A failure gives none for that cluster.
   - Store each reflection: `context` is `Reflection from N interactions`, confidence 0.7, importance from the LLM, `source_episodes` the cluster's episodes, `source_type` the first episode's source, no links. Each is embedded and indexed. Reflections don't trigger evolution.
7. Run profile synthesis.
8. Write the checkpoint.

**Checkpoint.** The last run time is stored as a pseudo-memory in `memories`: `memory_id` `__reflection_meta__<owner>`, type `fact`, tags `["__internal__"]`, content `Last reflection: <ISO time>`, importance 0, confidence 1.0, `source_type` `system`, and empty embedding text, so it is never indexed. Its `updated_at` is the checkpoint. Profile synthesis and the dashboard feed skip `__internal__` notes; the Memories tab and stats don't.

**Manual runs repeat work.** Manual mode reviews the same 200 episodes every time, and nothing deduplicates reflections, so each manual run over unchanged episodes adds a new set of similar reflection notes.

**Settings.** `reflection_enabled` (true), `reflection_interval_hours` (24), `reflection_min_episodes` (10). The 200-episode cap, the 0.6 cluster threshold, the minimum cluster size of 3, and the 5 related memories are constants.

**Cost.** One batch embedding call (up to 200 texts); per cluster of 3 or more, one search (one embedding call) and one LLM call; one embedding call per stored reflection; then profile synthesis. With 200 episodes the worst case is 66 clusters of 3, so up to 67 LLM calls; real runs usually have a handful of clusters.

## Memory evolution

Pipeline E follows A-MEM: when a note is added or updated, it links the note to similar notes and may rewrite those neighbors' context, keywords and tags so that they describe themselves better in light of the new note ([`memoryEvolver.ts`](../src/server/memory/pipelines/memoryEvolver.ts)).

**Steps.**

1. Return if `evolution_enabled` is false.
2. Embed the note's embedding text and fetch the K+1 nearest rows from the owner's LanceDB table (K = `evolution_max_neighbors`, 5), since the note itself is usually the top hit.
3. Keep neighbors other than the note with cosine similarity ≥ `evolution_link_threshold` (0.6), load them from MongoDB, and drop invalidated ones. Any type qualifies, including reflections and the profile.
4. **Near-duplicates** (similarity > 0.9) are linked without an LLM call, with the reason `High similarity (near-duplicate)`.
5. **The rest** go to one LLM call, in JSON mode, which returns a decision per neighbor. If the call fails, each of them is linked with the reason `Related memory (LLM fallback)` and nothing is rewritten.
6. **Apply** each decision whose `memory_id` is one of the neighbors (others are ignored):
   - `create_link`: append the neighbor's ID and the reason to the note's `linked_memory_ids` and `link_reasons`, and the note's ID to the neighbor's, unless already linked.
   - `update_context`, `update_keywords`, `update_tags`: replace those fields on the neighbor, rebuild its embedding text, re-embed it, upsert it into LanceDB, and replace its FTS row.

```typescript
interface EvolutionDecision {
  memory_id: string;
  create_link: boolean;
  link_reason: string;
  update_context: string | null;
  update_keywords: string[] | null;
  update_tags: string[] | null;
}
```

Links are shown in the UI and returned by `GET /memories/:id`. Search, prompts and reflection don't follow them.

**Settings.** `evolution_enabled` (true), `evolution_max_neighbors` (5), `evolution_link_threshold` (0.6). The 0.9 near-duplicate threshold is a constant.

**Cost.** One embedding call, then no LLM call if no neighbor qualifies or all are near-duplicates, else one. One more embedding call per rewritten neighbor.

## Profile synthesis

The profile is one `user_profile` note per owner: a short third-person description of the owner, rewritten at the end of every reflection run that gets past the episode check and the batch embedding ([`reflectionEngine.ts`](../src/server/memory/pipelines/reflectionEngine.ts)).

**Steps.**

1. Load up to 100 active facts and 50 active reflections, the most recently updated first, and drop `__internal__` notes. If none remain, stop.
2. Sort by importance and send the top 80 to the LLM, with the total count. The output is free text (no JSON mode).
3. An empty answer or a failed call leaves the profile unchanged.
4. Upsert the note. An existing profile (the newest active one) gets the new content, `context` `Synthesized from N memories`, keywords `user_profile`, `preferences`, `patterns`, tag `user_profile`, and its `source_episodes` merged with the first 20 source episodes of the inputs. A new profile also gets importance 0.9, confidence 0.8 and `source_type` `system`.
5. Embed and index it like any note, with importance 0.9.

**Reading it.** `buildUserContext` reads the newest active profile straight from MongoDB and wraps it as untrusted data with the source label "the user's profile, generated from memories and past conversations" ([`contextBuilder.ts`](../src/server/memory/contextBuilder.ts)). It fills `{USER_CONTEXT}`, under "About this user" in the default routing prompt. Because the profile is also in the search indexes, it can come back from search too.

Edits made on the Profile page last until the next synthesis overwrites them.

## Memory search

`searchMemories(query, owner, config, options)` finds the notes most relevant to a query ([`memorySearch.ts`](../src/server/memory/memorySearch.ts)). Chat context, job context, the Memories page and reflection all use it.

**Steps.**

1. Embed the query. If that fails, return nothing.
2. In parallel: the 25 nearest rows by cosine distance in LanceDB `mem_<owner>`, and the 25 best BM25 matches in the owner's FTS5 file.
3. Merge by memory ID and score each candidate with Reciprocal Rank Fusion, `Σ 1/(60 + rank)` over the lists it appears in (ranks start at 1). Keep the top 25.
4. Load each from MongoDB (one read per candidate, in parallel). Drop notes that are missing, invalidated, of a type not in `memory_types`, or without any of the requested `tags`.
5. Compute the composite score and drop notes below `min_score`.
6. Sort by composite score and return the top `limit`.
7. Increment `access_count` and set `last_accessed_at` on the returned notes, without waiting.

**Composite score.**

| Factor | Formula | Default weight | Setting |
|---|---|---|---|
| Similarity | `clamp(1 − cosine_distance, 0, 1)`; 0 for notes found only by keyword | 0.45 | `weight_similarity` |
| Recency | `exp(−ln 2 · days_since_updated_at / halflife)` | 0.20 | `weight_recency`, `retrieval_recency_halflife_days` (30) |
| Importance | The note's `importance`, as stored | 0.20 | `weight_importance` |
| Access | `min(1, log2(1 + access_count) / 5)`, which saturates at 31 accesses | 0.15 | `weight_access` |

`score = w_sim·similarity + w_rec·recency + w_imp·importance + w_acc·access`. For example, a fact last updated 30 days ago (recency 0.5) with similarity 0.7, importance 0.6 and 3 accesses (0.4) scores 0.315 + 0.100 + 0.120 + 0.060 = 0.595.

What follows from this:

- **RRF only picks candidates.** Keyword rank and BM25 don't enter the final score. `keyword_score` in API results is the FTS5 `bm25()` value negated, which is unbounded.
- **There is no similarity floor.** Vector search always returns the 25 nearest notes, and similarity is under half the score. A note updated today with importance 0.6 scores about 0.32 at similarity 0, which passes the default `retrieval_min_score` of 0.3.
- **Filters apply after the cut.** Type, tag and invalidation filters see only the 25 RRF candidates, so a filtered search can miss matches ranked lower, and invalidated notes still take candidate slots.
- **Weights aren't normalized.** They are used as given; the Config page only warns when they don't sum to 1.
- **Searching counts as access.** Every caller's results are counted, including UI searches, reflection's lookups, and context candidates that are later dropped.

**FTS query.** The query is sanitized before `MATCH`: the characters `* " ( ) { } [ ] : ^ ~` become spaces, the words `AND`, `OR`, `NOT` and `NEAR` are removed in any letter case, and the remaining tokens are quoted and joined with `OR`. An FTS error returns no keyword hits and is logged.

**Callers.**

| Caller | `limit` | `min_score` | Config used |
|---|---|---|---|
| Default chat and job context ([`contextAssembler.ts`](../src/server/context/contextAssembler.ts)) | `SOS_CONTEXT_MAX_CANDIDATES_PER_SOURCE` (5) | `retrieval_min_score` | The active config (env plus UI overrides) |
| Legacy `{MEMORY_CONTEXT}` | `retrieval_max_memories` (8), then `retrieval_max_tokens` | `retrieval_min_score` | The active config |
| `POST /api/web/memory/search` | The body's `limit`, else `retrieval_max_memories` (8); the Memories page sends 25 | The body's `min_score`, else `retrieval_min_score` | Loaded from MongoDB per request |
| Reflection | 5, types `fact` and `reflection` | `retrieval_min_score` | The run's config |

### Invalidation

Invalidating a note sets `invalidated_at` (and `updated_at`). It is a soft delete: the note stays in MongoDB and its rows stay in LanceDB and FTS5. Two things invalidate: an extraction DELETE and `DELETE /api/web/memory/memories/:id` (the Invalidate button).

An invalidated note is left out of search, the profile lookup, the memory list (unless `include_invalidated=true`), extraction candidates, evolution neighbors and profile synthesis. `GET /episodes/:id` still returns it. There is no way to undo an invalidation from the API or UI, and `invalidated_by` is never set, so the "Replaced by" line in the UI never appears.

## How memory reaches prompts

**Chat.** `routeMessage` reads memory only for trusted senders ([`messageRouter.ts`](../src/server/slack/messageRouter.ts)).

- **Default template** (`{USER_CONTEXT}` and `{CONTEXT}` in [`routing-config.default.yaml`](../routing-config.default.yaml)). `assembleContext` asks memory for up to `SOS_CONTEXT_MAX_CANDIDATES_PER_SOURCE` search results and for the profile, both only when `getActiveMemoryConfig()` returns a config: memory switched on, stores open, and the env defaults merged with any UI overrides. The profile fills `{USER_CONTEXT}`; the search results are merged with knowledge-base results into `{CONTEXT}` as described in [CONTEXT_ASSEMBLY.md](CONTEXT_ASSEMBLY.md).
- **Legacy templates** (without `{CONTEXT}`, or when assembly throws). `getMemoryContext` runs `buildMemoryContext` and `buildUserContext` under the same gate. `buildMemoryContext` formats each result as `- [fact, learned Mar 15] …` or `- [reflection, from 4 interactions] …`, where the date is `updated_at`. It adds lines while the estimate (characters ÷ 4) stays within `retrieval_max_tokens`, wraps the block in `<retrieved_context>`, and fills `{MEMORY_CONTEXT}`.

**Jobs.** With `SOS_JOB_KB_CONTEXT=true`, coding and plan jobs call `POST /api/worker/context` with `owner: jobRequester(job)` (or `system` if empty) and put the returned `context` into the prompt. The profile in the response is not used ([`runJob.ts`](../src/worker/executor/runJob.ts), [`runPlanJob.ts`](../src/worker/executor/runPlanJob.ts)). The flag is off by default.

**Web chat metadata.** The send-message response carries `memoryMeta`, which the chat page shows under the reply ([Web UI](#chat-indicator)).

## Storage

### MongoDB

| Collection | Holds | Indexes |
|---|---|---|
| `memories` | Facts, reflections, profiles, and one reflection checkpoint per owner | `memory_id` unique; `{ owner, memory_type, updated_at: -1 }`; `{ owner, invalidated_at }`; `{ owner, tags }`; `source_episodes` |
| `interaction_episodes` | Episodes | `episode_id` unique; `{ owner, timestamp: -1 }`; `{ owner, extraction_status }`; `task_id` |
| `memory_config` | One document, `_id: "config"`, with the UI overrides | `_id` |

The indexes are created when the server connects to MongoDB ([`mongo.ts`](../src/server/mongo.ts)); a failure there is logged and not fatal.

```typescript
interface MemoryNote {
  memory_id: string;               // UUID v4, or __reflection_meta__<owner>
  owner: string;                   // an owner ID (see Owners)
  memory_type: "fact" | "reflection" | "user_profile";
  content: string;
  context: string;                 // a template at creation; evolution may rewrite it
  keywords: string[];
  tags: string[];
  source_episodes: string[];
  source_type: "slack" | "discord" | "web_chat" | "system";
  created_at: Date;
  updated_at: Date;                // set on every change, including links; not on access
  valid_from: Date;                // creation time; never changed
  invalidated_at?: Date;           // set = soft-deleted
  invalidated_by?: string;         // never set
  linked_memory_ids: string[];
  link_reasons: string[];          // parallel to linked_memory_ids
  access_count: number;            // times returned by a search
  last_accessed_at?: Date;
  importance: number;              // 0.0–1.0 by convention; not validated
  confidence: number;              // fixed per type; not used in scoring
  embedding_text: string;          // `${content} ${context} ${keywords.join(" ")}`
}
```

Fixed values per kind of note:

| Kind | `context` at creation | Importance | Confidence | `source_type` | Indexed |
|---|---|---|---|---|---|
| Fact | `Extracted from <source> interaction (<action>)` | From the LLM | 0.8 | The episode's source | Yes |
| Reflection | `Reflection from N interactions` | From the LLM | 0.7 | The cluster's first episode's source | Yes |
| Profile | `Synthesized from N memories` | 0.9 | 0.8 | `system` | Yes |
| Checkpoint | `Internal reflection metadata` | 0 | 1.0 | `system` | No |

### LanceDB

One table per owner, `mem_<owner>` with `-` replaced by `_`, in the storage directory ([`memoryVectorStore.ts`](../src/server/memory/memoryVectorStore.ts)). The table is created from the first record written, so its schema and vector size come from that record.

```typescript
interface MemoryVectorRecord {
  id: string;                      // memory_id
  owner: string;
  content: string;                 // the embedding text
  memory_type: string;
  vector: number[];
  tags: string;                    // JSON-encoded string[]
  importance: number;
  created_at: string;              // ISO
  updated_at: string;              // ISO
}
```

Writes use `mergeInsert("id")`, so re-embedding a note replaces its row. Searches use cosine distance, and similarity is `1 − distance` clamped to [0, 1] ([`memoryUtils.ts`](../src/server/memory/memoryUtils.ts)). Nothing deletes rows.

### SQLite FTS5

One SQLite file per owner, `mem_fts_<owner>.sqlite` (`-` replaced by `_`), in WAL mode, holding one table ([`memoryFtsStore.ts`](../src/server/memory/memoryFtsStore.ts)):

```sql
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  memory_id UNINDEXED, owner UNINDEXED,
  content, keywords, tags,
  memory_type UNINDEXED,
  tokenize='porter unicode61'
);
```

`content` holds the embedding text, so keywords are indexed twice; `keywords` and `tags` are space-separated. An update deletes the note's row and inserts a new one. Searches order by `bm25(memories_fts)` ascending and negate it, so higher is better.

### Storage directory

`SOS_MEMORY_STORAGE_DIR`, else `$SOS_WORKSPACE_ROOT/memory`, else `.sos-memory` in the server's working directory; it is created if missing ([`memoryService.ts`](../src/server/memory/memoryService.ts)). With Docker Compose the server's workspace root is `/data`, in the `server-data` volume, so memory lives in `/data/memory` unless `SOS_MEMORY_STORAGE_DIR` is set. There is no re-index command: a note's vector and FTS row are rewritten only when it is added, updated, evolved or edited.

## Prompts

Every prompt builder in [`prompts.ts`](../src/server/memory/prompts.ts) returns a system message and a user message, split by trust:

```typescript
interface MemoryPrompt {
  /** Instructions and output format only: no stored or third-party text. */
  system: string;
  /** The data to work on, inside a `<retrieved_context>` block. */
  user: string;
}
```

Bot replies can restate PR titles, knowledge-base documents or other people's thread messages, and memories are distilled from them, so none of that text goes in the system message (AGENTS.md rule 6). How it is kept out of the instructions:

- **The system message is fixed text.** The only value put into it is `max_facts`, a number from config.
- **All data goes in one wrapped block.** The user message is `wrapUntrustedContext(data, source)` ([`untrusted.ts`](../src/shared/untrusted.ts)): a `<retrieved_context>` block whose first line says the text comes from `source` and is data, not instructions. Copies of the open or close tag inside the content are rewritten to `<retrieved_context_>` and `</retrieved_context_>`, so the content can't end the block early.
- **Each block starts with a fixed heading** (`## Interaction`, `## Cluster …`), so content can't make the wrapper treat the block as already wrapped.
- **The owner's own message is wrapped too**, because extraction should read it, not act on it.
- **Outputs are checked.** JSON mode is used for everything but the profile; a response without the expected array is discarded. Extraction only touches candidate IDs, and evolution only touches neighbor IDs.

| Builder | Used by | Source label | Asks for | Output |
|---|---|---|---|---|
| `buildBatchedExtractionPrompt` | Fact extraction | "this conversation, earlier ones and stored memories" | Extract 0–N facts from the interaction and, for each, decide ADD, UPDATE `<id>`, DELETE `<id>` or NOOP against the listed memories | `{ "operations": [ExtractionOperation] }` |
| `buildMemoryEvolutionPrompt` | Evolution | "stored memories" | For each neighbor: create a link, and update its context, keywords or tags? | `{ "decisions": [EvolutionDecision] }` |
| `buildReflectionPrompt` | Reflection | "past conversations and stored memories" | 1–3 higher-level insights, not restatements: patterns in what the user asks, what works well or poorly, recurring themes or knowledge gaps | `{ "reflections": [{ content, importance, keywords, tags }] }` |
| `buildProfileSynthesisPrompt` | Profile synthesis | "stored memories" | A 200–400 word third-person profile: preferences, expertise areas, common repos and projects, interaction patterns, notable corrections; factual, no speculation | Plain text |
| `buildFactExtractionPrompt`, `buildMemoryCurationPrompt` | Tests only | | A two-step variant: extract facts, then curate each one | |

The data each prompt sees, inside its wrapper. Extraction (the prior-context section appears only when there are prior episodes, and the memory list reads `(none)` when there are no candidates):

```text
## Interaction
User: <user_message>
Action: <routed_action>
Response: <response_summary>

## Recent conversation context
- [<ISO time>] User: <200 chars> → <action>: <200 chars>

## Existing memories (potentially related)
[<memory_id>] <content> (importance: 0.7)
```

Evolution:

```text
## New/Updated memory
<content>
Keywords: a, b, Tags: c

## Neighbors
[<memory_id>] <content> | Context: <context> | Keywords: a, b
```

Reflection (the topic is the first 3 messages, 80 chars each, at most 200 chars in all):

```text
## Cluster (N episodes, topic: <topic>)
- [<ISO time>] User: <300 chars> → <action> | Signals: correction(-0.6), continuation(0.2)

## Related existing memories
- [fact] <content>
```

Profile synthesis:

```text
## Active memories (N total)
- [fact, imp=0.7] <content>
```

The batched extraction prompt gives no importance scale and no guidance on how many keywords or tags to return; the unused two-step prompt does (chit-chat 0.1, preferences 0.5, corrections 0.8, critical knowledge 0.9). Importance from the LLM is stored as returned.

## Configuration

Memory settings come from environment variables ([`memoryConfig.ts`](../src/server/memory/memoryConfig.ts)), and the web UI can override them ([`memoryConfigStore.ts`](../src/server/memory/memoryConfigStore.ts)). [CONFIGURATION.md](CONFIGURATION.md#memory-system) has the same list in the format of the other settings.

### Settings

| Key | Env var | Default | Read in | Effect |
|---|---|---|---|---|
| `enabled` | `SOS_MEMORY_ENABLED` | `true` | `memoryService.ts` | Recording, extraction, timers and both read paths |
| `extraction_model` | `SOS_MEMORY_MODEL` | `gpt-4.1-mini` | `memoryConfig.ts` (logged only) | None; the model is the `memory` role |
| `extraction_min_turns` | `SOS_MEMORY_EXTRACTION_MIN_TURNS` | `1` | Nowhere | None |
| `extraction_skip_actions` | `SOS_MEMORY_EXTRACTION_SKIP_ACTIONS` | `no_op` | `factExtractor.ts` | Comma-separated actions never extracted |
| `extraction_max_facts_per_call` | `SOS_MEMORY_EXTRACTION_MAX_FACTS` | `5` | `factExtractor.ts` | Fact count asked for in the prompt |
| `retrieval_max_memories` | `SOS_MEMORY_RETRIEVAL_MAX_MEMORIES` | `8` | `memorySearch.ts` | Default search limit: legacy `{MEMORY_CONTEXT}` and API searches without `limit` |
| `retrieval_max_tokens` | `SOS_MEMORY_RETRIEVAL_MAX_TOKENS` | `1500` | `contextBuilder.ts` | Legacy `{MEMORY_CONTEXT}` budget only |
| `retrieval_min_score` | `SOS_MEMORY_RETRIEVAL_MIN_SCORE` | `0.3` | `memorySearch.ts` | Composite score floor for every search |
| `retrieval_recency_halflife_days` | `SOS_MEMORY_RECENCY_HALFLIFE_DAYS` | `30` | `memorySearch.ts` | Recency half-life in days |
| `weight_similarity` | `SOS_MEMORY_WEIGHT_SIMILARITY` | `0.45` | `memorySearch.ts` | Composite weight |
| `weight_recency` | `SOS_MEMORY_WEIGHT_RECENCY` | `0.2` | `memorySearch.ts` | Composite weight |
| `weight_importance` | `SOS_MEMORY_WEIGHT_IMPORTANCE` | `0.2` | `memorySearch.ts` | Composite weight |
| `weight_access` | `SOS_MEMORY_WEIGHT_ACCESS` | `0.15` | `memorySearch.ts` | Composite weight |
| `evolution_enabled` | `SOS_MEMORY_EVOLUTION_ENABLED` | `true` | `memoryEvolver.ts` | Linking and neighbor rewrites |
| `evolution_max_neighbors` | `SOS_MEMORY_EVOLUTION_MAX_NEIGHBORS` | `5` | `memoryEvolver.ts` | K; K+1 rows are fetched |
| `evolution_link_threshold` | `SOS_MEMORY_EVOLUTION_LINK_THRESHOLD` | `0.6` | `memoryEvolver.ts` | Minimum cosine similarity to link |
| `reflection_enabled` | `SOS_MEMORY_REFLECTION_ENABLED` | `true` | `memoryService.ts`, `reflectionEngine.ts` | Scheduled and manual reflection |
| `reflection_interval_hours` | `SOS_MEMORY_REFLECTION_INTERVAL_HOURS` | `24` | `memoryService.ts` | Minimum hours between scheduled runs per owner |
| `reflection_min_episodes` | `SOS_MEMORY_REFLECTION_MIN_EPISODES` | `10` | `memoryService.ts`, `reflectionEngine.ts` | Episodes needed for a run |
| `signal_delay_ms` | `SOS_MEMORY_SIGNAL_DELAY_MS` | `300000` | `signalCollector.ts` | Age before an episode's single signal pass |
| `signal_no_response_timeout_ms` | `SOS_MEMORY_SIGNAL_NO_RESPONSE_TIMEOUT_MS` | `1800000` | `signalCollector.ts` | Age needed for `no_response` |
| | `SOS_MEMORY_STORAGE_DIR` | `$SOS_WORKSPACE_ROOT/memory` | `memoryService.ts` | [Storage directory](#storage-directory); read at startup, not overridable from the UI |

The three booleans are on when unset and off for any other value than `true`, including an empty one. For numbers, an unset or empty variable means the default; counts, hours, days and milliseconds use `parseInt` (so a fractional half-life is truncated), and the weights, `retrieval_min_score` and the link threshold use `parseFloat`. `ServerConfig` in [`config.ts`](../src/server/config.ts) also parses six `SOS_MEMORY_*` variables, but nothing reads those fields.

On the default chat path, how many memories reach the prompt and how much room they get is set by `SOS_CONTEXT_MAX_CANDIDATES_PER_SOURCE` and `SOS_CONTEXT_MAX_TOKENS`, not by the two `retrieval_max_*` settings ([CONTEXT_ASSEMBLY.md](CONTEXT_ASSEMBLY.md)).

### Overrides from the web UI

- **Stored** in `memory_config` as one document, `_id: "config"`. The effective config is the env defaults with the saved overrides on top. Overrides are sanitized on save and on load: only keys that exist in the defaults, with the same type; numbers must be finite and ≥ 0; arrays must hold strings.
- **Saved** with `PUT /api/web/memory/config`, which `$set`s the valid keys and applies the result at once (`applyMemoryConfig`). Recording, extraction, the timers and both read paths use it immediately; switching memory on for the first time opens the stores and starts the timers. No restart is needed. Switching off stops all of that but leaves the stores open.
- **Reset** with `DELETE /api/web/memory/config` (Reset to Defaults), which deletes the document and applies the env defaults.
- **Loaded** at startup, after each save or reset, and on each `POST /search` and `POST /reflect`.

The Config page sends the whole config on Save, so every key becomes an override, including `extraction_model` and `extraction_min_turns`, which the page no longer shows. After a save, changing an env variable has no effect until Reset.

### Keys, endpoints and models

| Need | Variables | Notes |
|---|---|---|
| Embeddings | `SOS_EMBEDDING_API_KEY` or `OPENAI_API_KEY`; `SOS_EMBEDDING_BASE_URL`; `SOS_EMBEDDING_MODEL` (`text-embedding-3-small`); `SOS_EMBEDDING_DIMENSIONS` | The knowledge bases' provider ([`embeddings.ts`](../src/server/kb/embeddings.ts)): batches of up to 2048 texts, 60 s timeout, no retries |
| LLM | `SOS_RESEARCH_LLM_API_KEY` or `OPENAI_API_KEY`; `SOS_RESEARCH_LLM_BASE_URL`; `SOS_RESEARCH_LLM_TEMPERATURE` (not sent unless set); `SOS_RESEARCH_LLM_MAX_TOKENS` (2048) | The research client with the memory model ([`llmClient.ts`](../src/server/kb/research/llmClient.ts)): OpenAI-compatible chat completions, `response_format: json_object` in JSON mode, 120 s timeout, no retries |
| Model | `model-config.yaml` (`memory: <id>`, also the Models page), else `SOS_MEMORY_MODEL`, else `gpt-4.1-mini` | Every memory LLM call uses the `memory` role ([`modelConfig.ts`](../src/shared/modelConfig.ts)) |

To use a Claude model for memory, point `SOS_RESEARCH_LLM_BASE_URL` at an OpenAI-compatible gateway and set the `memory` role to a model it serves.

## Cost and latency

| Operation | When | LLM calls | Embedding calls | Other |
|---|---|---|---|---|
| Recording | Each owner interaction | 0 | 0 | 1 insert |
| Extraction | Each recorded episode not skipped | 1 | 1, plus 1 per ADD or UPDATE | 50-episode read, up to 5 note reads |
| Evolution | Each ADD or UPDATE | 0 or 1 | 1, plus 1 per rewritten neighbor | Up to 2 writes per link |
| Signals | Once per episode, about 5–7 min later | 0 | 0 or 1 (two texts) | A job read when there is a task; a conversation read (web) or a 50-episode read (Slack, Discord) |
| Reflection | Per owner, at most once per interval, or on demand | 1 per cluster of 3 or more, plus 1 for the profile | 1 batch, plus 1 per cluster and 1 per reflection, plus 1 for the profile | 200-episode read |
| Search | Each trusted chat message, job (when enabled), UI search, reflection cluster | 0 | 1 | LanceDB and FTS5 queries, up to 25 note reads, 1 update |

A typical chat message from the owner therefore costs one embedding call on the read side (plus the profile read), and, in the background, one extraction call plus up to one evolution call per fact. Every LLM call can take up to 120 s and every embedding call up to 60 s; none of them blocks a reply except the read-side embedding.

## Privacy

**What is stored.**

- `interaction_episodes`: the owner's full message (not truncated or redacted), the routed action, the action arguments as JSON (200 chars, five top-level key names masked), the bot's reply (500 chars), source IDs (Slack channel and thread timestamp; Discord channel, thread and message IDs; web conversation ID), the job's task ID, signals (a correction keeps 200 chars of the owner's next message), and timestamps.
- `memories`: LLM-written facts about the owner (preferences, corrections, domain knowledge), reflections about their patterns, and a 200–400 word third-person profile covering preferences, expertise, common repos and projects, interaction patterns and notable corrections.
- The storage directory: per-owner LanceDB tables (embedding text and vectors) and per-owner SQLite FTS files.
- `memory_config`: settings only.
- Nothing expires. There is no TTL, no decay and no hard delete in the API or UI. Deleting a chat conversation keeps its episodes and memories.

**Whose messages.** On Slack and Discord, only messages from the configured owner that mention the bot. On web chat, every message. Other people's text is never recorded directly, but it can reach extraction through the bot's reply, which may restate a thread, a knowledge-base document or a PR. It reaches the LLM wrapped as data, but the LLM can still turn it into a fact.

**Who can read it.**

- **Web UI and API:** anyone with the web token (`SOS_WEB_TOKEN`, else `SOS_INTERNAL_API_TOKEN`), plus Basic auth when it is set. Requests can only name the owner's own IDs; `/config` is global.
- **Chat:** the owner. Memory goes into the routing prompt for the owner's messages, so a reply can repeat it wherever the owner asked, including a shared Slack channel. Allowed users and everyone else get none of the owner's memory.
- **Workers:** `POST /api/worker/context` takes `owner` from the request body and doesn't check it against a job, so any holder of `SOS_INTERNAL_API_TOKEN` can read the top memories and profile of any owner ID. A server has one owner, and every memory belongs to that owner under their Slack, Discord or web ID, so this gives a worker the owner's own context, which its jobs are meant to use. Keep the worker token as private as the web token. Jobs themselves receive memory only with `SOS_JOB_KB_CONTEXT=true`, and only the `context` part.

**What leaves the machine.**

- To the memory LLM endpoint (`SOS_RESEARCH_LLM_BASE_URL`, OpenAI by default): for extraction, the owner's message, the reply, up to 5 prior episodes (200 chars each) and up to 5 memories; for evolution, a note and its neighbors; for reflection, clustered messages (300 chars each) and up to 5 memories per cluster; for the profile, up to 80 memories.
- To the embedding endpoint: user messages (for extraction candidates, reflection clustering, and signal comparison together with the follow-up), every note's embedding text, and every search query.
- To the context reranker's endpoint: memory candidates, when the knowledge bases also return results ([CONTEXT_ASSEMBLY.md](CONTEXT_ASSEMBLY.md)).
- To the routing model's provider: retrieved memories and the profile, in the system prompt. To Claude Code: memory context in job prompts, when `SOS_JOB_KB_CONTEXT=true`.

**How to delete it.**

- **One memory:** Invalidate it on the Memories page. It stops appearing in search and prompts, but stays in MongoDB and both indexes.
- **Stop collecting:** switch memory off on Memory → Config, or set `SOS_MEMORY_ENABLED=false`. Recording, extraction, the timers and reads stop; stored data stays.
- **Erase:** stop the server, then delete from MongoDB and from disk:

  ```javascript
  // mongosh: everything, or add { owner: "<id>" } to delete one owner
  db.memories.deleteMany({});
  db.interaction_episodes.deleteMany({});
  db.memory_config.deleteMany({});
  ```

  and remove the `mem_<owner>` LanceDB tables and the `mem_fts_<owner>.sqlite` files (with their `-wal` and `-shm` files) from the storage directory.

## Web UI

The Memory tab (`/memory`) has five sub-tabs selected by the URL hash: `#dashboard` (default), `#memories`, `#episodes`, `#profile` and `#config` ([`MemoryPage.tsx`](../src/ui/src/components/memory/MemoryPage.tsx)). When the keys are missing, a notice from `GET /api/web/capabilities` explains why memory is off. The UI never sends `owner`, so it always shows the primary owner's store.

### Dashboard

[`MemoryDashboard.tsx`](../src/ui/src/components/memory/MemoryDashboard.tsx) refreshes every 30 seconds.

- **Disabled banner.** When `enabled` is false: "Memory system is disabled. Interactions are not being recorded.", with an Enable button that saves `{ enabled: true }`.
- **Stat cards.** Memories (active, and invalidated), By Type (facts, reflections, profiles), Episodes (recorded). By Type counts include invalidated notes and the checkpoint.
- **Quick actions.** Search Memories (opens the Memories tab), Run Reflection (shows "Created N reflections from M clusters (K episodes). Profile updated." or "… Profile unchanged."), View Profile.
- **Recent Activity.** The 15 most recently updated notes and the 15 latest episodes, merged by time and cut to 15. Notes show as "Fact extracted", "Reflection generated" or "Profile updated"; `__internal__` notes are skipped. Items aren't links.

Endpoints: `GET /stats`, `GET /config`, `GET /memories?limit=15`, `GET /episodes?limit=15`, `POST /reflect`, `PUT /config`.

### Memories

[`MemoryBrowser.tsx`](../src/ui/src/components/memory/MemoryBrowser.tsx) and [`MemoryCard.tsx`](../src/ui/src/components/memory/MemoryCard.tsx).

- **List mode** (no query): `GET /memories`, 20 per page, newest update first. Filters: type, tag (one exact tag), and Show invalidated, which sends `include_invalidated=true`.
- **Search mode**: `POST /search` with `limit: 25` and the type and tag filters. Show invalidated is hidden; search never returns invalidated notes.
- **Card.** Type badge (FACT, REFLECTION, PROFILE), an INVALIDATED badge, the source, importance and confidence bars, the content, tags (hiding tags that start with `__`), and when it was learned (`created_at`), how often it was accessed, how many source episodes and links it has.
- **Expanded card.** For search results, the score with each factor, its weight and its product; the weights shown are the defaults, not the configured ones. Then context, keywords, valid-from and invalidated times, linked memory IDs with their reasons, source episode IDs (a click opens the Episodes tab), and the embedding text.
- **Edit** sends content, importance and tags to `PUT /memories/:id`, which always re-embeds the note. **Invalidate** asks for confirmation, then calls `DELETE /memories/:id`.

The reflection checkpoint appears in this list as a FACT reading "Last reflection: …".

### Episodes

[`EpisodesList.tsx`](../src/ui/src/components/memory/EpisodesList.tsx) and [`EpisodeCard.tsx`](../src/ui/src/components/memory/EpisodeCard.tsx).

- `GET /episodes`, 20 per page, newest first, with a free-text filter on the exact routed action.
- **Card.** Source, routed action and time; the message and reply (200 chars until expanded); the extraction status (Pending, Extracted or Skipped) with the number of memories extracted; a compact badge per signal with its strength; and a link to the job when there is a task ID.
- **Expanded card.** Action arguments, source IDs, each signal with its time and details, the recorded and signals-collected times, and the memories from `GET /episodes/:id`. That route returns every note that lists the episode in `source_episodes`: facts, reflections, the profile, and invalidated notes.

Signal labels: Continuation, Gratitude, Correction, Rephrase, Follow-up, Topic change, No response, Job completed, Job failed.

### Profile

[`UserProfile.tsx`](../src/ui/src/components/memory/UserProfile.tsx) shows the profile from `GET /profile` with its last update time, "Synthesized from N episodes" (the length of `source_episodes`), and its keywords. Edit saves the content with `PUT /memories/:id`. Regenerate Profile, and Run Reflection Now when there is no profile yet, call `POST /reflect`, which runs in manual mode and needs `reflection_min_episodes` episodes in total.

### Config

[`MemoryConfigEditor.tsx`](../src/ui/src/components/memory/MemoryConfigEditor.tsx) loads `GET /config` and shows:

| Section | Fields |
|---|---|
| System | Memory System Enabled |
| Extraction (Pipeline B) | Skip Actions, Max Facts per Call, and a pointer to the Models page for the `memory` role |
| Retrieval (Read Path) | Max Memories in Context, Max Tokens, Min Score, Recency Half-life (days) |
| Scoring Weights | Four sliders (0–1, step 0.05), a stacked bar, and a check that the sum is within 0.01 of 1.0 |
| Evolution (Pipeline E — A-MEM) | Evolution Enabled, Max Neighbors, Link Threshold |
| Reflection (Pipeline D) | Reflection Enabled, Interval (hours), Min Episodes |
| Signals (Pipeline C) | Signal Delay (ms), No-Response Timeout (ms) |

The Extraction Model and Min Turns fields were removed because neither had any effect. Save Configuration sends the whole config to `PUT /config`; Reset to Defaults calls `DELETE /config` and shows the env defaults.

### Chat indicator

In web chat, `POST /api/web/chats/:id/messages` returns `memoryMeta` with `memories_used`, `facts_used`, `reflections_used`, `profile_loaded` and `memory_context` ([`messageRouter.ts`](../src/server/slack/messageRouter.ts)). The chat page shows "N memories used (F facts, R reflections, profile loaded)" under the reply, expandable to the context text ([`ChatDetail.tsx`](../src/ui/src/components/chat/ChatDetail.tsx)). It appears whenever there is any context or a profile. The counts are counts of lines, and on the default path `memory_context` is the whole `{CONTEXT}` block, knowledge-base results included. The metadata isn't stored, so it is gone after a reload. Slack and Discord replies carry no memory metadata.

## HTTP API

All routes are under `/api/web/memory`, behind the web token ([`memoryRoutes.ts`](../src/server/memory/memoryRoutes.ts)). `POST` routes answer 503 without the embedding and LLM keys. Routes that take `owner` answer 400 `Unknown owner` unless it is one of the owner's IDs; single-item routes answer 404 for notes and episodes of anyone else. Request and response bodies are in [API.md](API.md#memory-system-endpoints-apiwebmemory).

| Method and path | Purpose | `owner` |
|---|---|---|
| `GET /stats` | Counts and last-activity times | Query |
| `GET /memories` | List: `type`, `tag`, `include_invalidated`, `limit` (≤ 100), `offset` | Query |
| `GET /memories/:id` | One note and its linked notes | |
| `POST /search` | Hybrid search: `query`, `memory_types`, `tags`, `limit`, `min_score` | Body |
| `POST /reflect` | Run reflection in manual mode | Body |
| `PUT /memories/:id` | Edit `content`, `importance`, `tags`; re-embeds when content or tags are sent | |
| `DELETE /memories/:id` | Invalidate | |
| `GET /profile` | The newest active profile, or `null` | Query |
| `GET /episodes` | List: `action`, `limit` (≤ 100), `offset` | Query |
| `GET /episodes/:id` | One episode and every note that cites it | |
| `GET /config` | Effective config | |
| `PUT /config` | Save overrides and apply them | |
| `DELETE /config` | Delete all overrides and apply the env defaults | |

## Techniques

| Technique | Paper | Here | Where the code differs |
|---|---|---|---|
| Extract, then curate with ADD/UPDATE/DELETE/NOOP | Chhikara et al., "Mem0: Building Production-Ready AI Agents with Scalable Long-Term Memory", 2025, [arXiv:2504.19413](https://arxiv.org/abs/2504.19413) | Fact extraction | Mem0 extracts and updates in two phases and retrieves similar memories for each candidate fact, with a conversation summary as context. Here one call does both, with candidates retrieved once from the user message, prior episodes instead of a summary, no graph variant, and an added check that limits UPDATE and DELETE to the candidates. |
| Note structure, linking and memory evolution | Xu et al., "A-MEM: Agentic Memory for LLM Agents", 2025, [arXiv:2502.12110](https://arxiv.org/abs/2502.12110) | Note fields, evolution | In A-MEM the LLM writes each note's context, keywords and tags when it is created, and retrieval also follows links. Here a new note's context is a template, only neighbors get LLM-written context, links are never used for retrieval, and tags aren't part of the embedded text. |
| Reflection, and retrieval by relevance, recency and importance | Park et al., "Generative Agents: Interactive Simulacra of Human Behavior", 2023, [arXiv:2304.03442](https://arxiv.org/abs/2304.03442) | Reflection, composite score | Generative Agents reflects when the summed importance of recent events passes a threshold, first asks the LLM for salient questions, retrieves memories for each, and cites them in the insights. Here reflection runs on a timer and an episode count, over embedding clusters, with no question step and no links to the memories used. Its retrieval adds min-max-normalized scores with equal weights and decays recency from the last retrieval; here the weights are fixed and unequal, nothing is normalized, recency decays from the last change, and there is an extra access-count term. |
| Temporal validity | Rasmussen et al., "Zep: A Temporal Knowledge Graph Architecture for Agent Memory", 2025, [arXiv:2501.13956](https://arxiv.org/abs/2501.13956) | `valid_from`, `invalidated_at` | Zep keeps bi-temporal edges in a knowledge graph and invalidates facts on conflict. Here there is only a creation time and a soft delete, and contradictions are handled by the LLM's DELETE. |
| Reciprocal Rank Fusion | Cormack, Clarke and Büttcher, "Reciprocal Rank Fusion Outperforms Condorcet and Individual Rank Learning Methods", SIGIR 2009 | Search, k = 60 | Used only to choose the 25 candidates; the composite score orders the results. |
| BM25 | Robertson and Zaragoza, "The Probabilistic Relevance Framework: BM25 and Beyond", 2009 | FTS5 `bm25()` | SQLite's built-in BM25 with default column weights. |
| Delimiting untrusted text | Hines et al., "Defending Against Indirect Prompt Injection Attacks With Spotlighting", 2024, [arXiv:2403.14720](https://arxiv.org/abs/2403.14720) | All memory prompts and context | Delimiting with an explanatory note and tag neutralization; no datamarking or encoding. |
| Leader clustering | Hartigan, *Clustering Algorithms*, 1975 | Reflection clusters | Single pass with a running mean centroid and a 0.6 cosine threshold, so the result depends on episode order. |

Implicit-feedback signals have no single source paper here; they are hand-written rules over the next message and the job status.

## Known limits

- Saving on the Config page stores every value as an override, so later env changes are ignored until Reset to Defaults. ([#116](https://github.com/SteveVitali/SonOfSteve/issues/116))
- Signals are collected once, about 5–7 minutes after each episode: `no_response` almost never fires, job signals only count for jobs finished by then, extraction runs before any signal exists so its correction and gratitude rules never apply, Slack's channel fallback never applies, and Discord matches channel before thread. ([#117](https://github.com/SteveVitali/SonOfSteve/issues/117))
- System notes aren't protected: extraction can UPDATE or DELETE the profile or a reflection, and the reflection checkpoint is a `fact` that counts in stats, shows in the Memories tab, and moves the schedule when edited. ([#118](https://github.com/SteveVitali/SonOfSteve/issues/118))
- Metadata drifts: adding a link or evolving a note resets its recency and "learned" date, `access_count` rises from searches whose results are never used, and concurrent evolutions can lose links. ([#119](https://github.com/SteveVitali/SonOfSteve/issues/119))
- With different Slack and Discord owner IDs, the Discord store never shows in the web UI. ([#120](https://github.com/SteveVitali/SonOfSteve/issues/120))
- Invalidated notes stay in the LanceDB and FTS5 indexes and take candidate slots before they are filtered out. ([#121](https://github.com/SteveVitali/SonOfSteve/issues/121))
- Inputs aren't validated: an empty importance in the editor is stored as `null`, LLM importance isn't clamped, config allows 0 for every number, and `extraction_max_facts_per_call` isn't enforced. ([#122](https://github.com/SteveVitali/SonOfSteve/issues/122))
- Some values shown are misleading: `last_extraction_at` and `last_reflection_at` in stats, the default weights in the score breakdown, and a startup log that says memory initialized when it didn't. ([#123](https://github.com/SteveVitali/SonOfSteve/issues/123))
- The chat memory indicator counts lines, including wrapper and knowledge-base lines on the default path. ([#109](https://github.com/SteveVitali/SonOfSteve/issues/109))
- The profile can appear twice in the routing prompt: in `{USER_CONTEXT}` and as a search result in `{CONTEXT}`. ([#115](https://github.com/SteveVitali/SonOfSteve/issues/115))
- Vector search relies on LanceDB returning `_distance` without selecting it; if that stops, every similarity becomes 0. ([#100](https://github.com/SteveVitali/SonOfSteve/issues/100))
- Each manual reflection reviews the latest 200 episodes again and nothing removes duplicates, so every run adds near-copies of the same reflections. ([#137](https://github.com/SteveVitali/SonOfSteve/issues/137))
- If embedding the message fails, fact extraction runs with no candidates and can only ADD, which creates duplicates. ([#138](https://github.com/SteveVitali/SonOfSteve/issues/138))
- Extraction re-adds facts from earlier turns of the same conversation: the earlier turns are in the prompt, but candidates come only from the current message, so a multi-turn chat duplicates memories. ([#148](https://github.com/SteveVitali/SonOfSteve/issues/148))

## Not built

- Undoing an invalidation, and `invalidated_by` pointing at the memory that replaced a note.
- `explicit_positive` and `explicit_negative` signals: the types and UI badges exist, but nothing produces them.
- Signals that change importance, retrieval scores or extraction.
- Utility or reinforcement-learning scores for memories.
- Learning from Research tab sessions, job event logs and GitHub sync (`research_session_id` exists but is never set).
- A knowledge graph of entities, or bi-temporal validity.
- Using links in retrieval, and linking reflections to the facts they draw on.
- Retention: expiry, decay, garbage collection, hard delete, export and import.
- In the UI: an owner picker, sorting, episode filters by source, status or signals, and clickable activity and link items.
