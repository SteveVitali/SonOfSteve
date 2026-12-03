# Configuration Reference

All configuration is via environment variables in a single `.env` file (see `.env.example`).

## Server

| Variable | Required | Description |
|---|---|---|
| `SOS_SERVER_PORT` | No (default: 3000) | HTTP port |
| `SOS_SERVER_HOST` | No (default: `127.0.0.1`) | Interface to listen on. Loopback only by default; set `0.0.0.0` to accept connections from other machines (then also set a strong `SOS_WEB_TOKEN`, and preferably put it behind TLS) |
| `SOS_INTERNAL_API_TOKEN` | **Yes** | Shared secret for worker ↔ server auth |
| `SOS_WEB_TOKEN` | No (default: `SOS_INTERNAL_API_TOKEN`) | Token the web UI and `/api/web` use (sent as `X-SOS-Token`). Set it so browsers never hold the worker token |
| `MONGO_URI` | No (default: `mongodb://localhost:27017`) | MongoDB connection string. The default matches `docker compose up -d`. For Atlas, use your `mongodb+srv://` string (legacy alternative: `MONGO_HOST` + `MONGO_USERNAME` + `MONGO_PASSWORD`). |
| `MONGO_DB` | No (default: `son_of_steve`) | Database name |
| `SLACK_APP_TOKEN` | No | Socket Mode app token (`xapp-...`). Slack is optional — leave blank to disable. |
| `SLACK_BOT_TOKEN` | No | Bot OAuth token (`xoxb-...`). Required if Slack is enabled. |
| `SLACK_BOT_USER_ID` | No | Bot's Slack user ID (`U...`). Required if Slack is enabled. |
| `SOS_LLM_PROVIDER` | No (default: `openai_compatible` if `SOS_LLM_BASE_URL` is set, else `anthropic`) | LLM provider: `anthropic` or `openai_compatible` ([setup](SLACK_SETUP.md#llm-powered-message-routing)) |
| `SOS_LLM_MODEL` | No (default: `claude-haiku-5-5`) | Model for routing and chat replies. `claude-sonnet-5-5` scored the same on the [routing eval](../src/evals/routing/README.md) at about 20 times the cost |
| `SOS_LLM_API_KEY` | No | API key for the LLM provider. Falls back to `ANTHROPIC_API_KEY` if not set. |
| `SOS_LLM_BASE_URL` | Only for `openai_compatible` | Base URL for OpenAI-compatible endpoint (e.g., LiteLLM proxy) |
| `ANTHROPIC_BASE_URL` | No | Read by the Anthropic SDK: sends Anthropic requests through a proxy. Model IDs aren't checked when it's set, because proxies use their own names |
| `SOS_OWNER_ID` | No (default: `owner`) | The queue every job goes in and your workers poll. Set it to your Slack or Discord user ID, or leave it unset for web-only use. `SOS_REQUESTED_BY_SLACK_USER` is a deprecated alias |
| `SOS_SLACK_JOB_OWNER` | No (default: `SOS_OWNER_ID`) | The Slack user ID trusted as the owner. Only needed if it differs from `SOS_OWNER_ID` |
| `SOS_MAX_THREAD_MESSAGES` | No (default: 20) | Max Slack thread messages to fetch for context when @-mentioned in a thread |
| `SOS_MAX_ATTACHMENT_SIZE_MB` | No (default: 10) | Max total file attachment size (MB) per job. Files collected newest-first; oldest dropped when limit reached. |
| `SOS_SLACK_NOTIFY_USER` | No | Always @-mention this Slack user ID in bot messages (for personal notifications) |
| `DISCORD_BOT_TOKEN` | No | Discord bot token. Discord is optional — leave blank to disable. See [DISCORD_SETUP.md](DISCORD_SETUP.md). |
| `DISCORD_BOT_USER_ID` | No | Bot's Discord user ID (same as Application ID). Required if Discord is enabled. |
| `SOS_DISCORD_JOB_OWNER` | No (default: `SOS_OWNER_ID`) | The Discord user ID trusted as the owner. Only needed if it differs from `SOS_OWNER_ID` |
| `SOS_DISCORD_NOTIFY_USER` | No | Always @-mention this Discord user ID in bot messages (for personal notifications) |
| `SOS_GITHUB_ORG` | No | GitHub organization for the GitHub Hub and GitHub chat queries (e.g., `acme`). See [GitHub Hub](#github-hub-sync-engine) |
| `SOS_GITHUB_TEAM_SLUG` | No | Default GitHub team for team queries (e.g., `platform`) |
| `SOS_GITHUB_USERNAME` | No | GitHub username for "my" queries. Settings override it. Without either, the web UI uses the token owner's login; chat "my" queries find nothing |
| `SOS_ROUTING_CONFIG` | No | Path to `routing-config.yaml`. Auto-generated with defaults if missing. Falls back to same directory as `SOS_REPO_REGISTRY`. |
| `SOS_MODEL_CONFIG` | No | Path to `model-config.yaml`. Auto-generated with defaults if missing. |
| `SOS_WORKSPACE_ROOT` | No | Directory for clones/worktrees (also used by server for worktree status endpoint) |
| `SOS_REPO_REGISTRY` | No | Path to `repo-registry.yaml` (also used by server for PR listing and registry editor) |
| `WEB_BASIC_AUTH_USER` | No | Optional HTTP Basic auth for the web UI, **in addition to** the web token. Set both or neither: a half-set pair stops the server at startup |
| `WEB_BASIC_AUTH_PASS` | No | See `WEB_BASIC_AUTH_USER` |
| `SOS_WORKER_PROCESSES` | No (default: 1) | Number of worker processes to auto-spawn on server startup; `0` disables. Worktree slots are claimed with on-disk locks, so several workers can share a repo (up to its `max_worktrees`), but the lock around cloning and fetching is per process, so processes on one machine can collide there ([#146](https://github.com/SteveVitali/SonOfSteve/issues/146)). Their output goes to `$SOS_WORKSPACE_ROOT/logs/worker.log` |
| `SOS_JOB_MAX_ATTEMPTS` | No (default: 3) | Times a job may be claimed. A job whose lease keeps expiring (a crashing worker, or a step longer than the lease) fails with `TOO_MANY_ATTEMPTS` instead of being re-run, and re-paid for, indefinitely |
| `SOS_ENABLE_SHELL_ACTIONS` | No (default: `false`) | Allow routing actions with `execution.type: shell` to run. They are owner-only either way. See [ARCHITECTURE.md](./ARCHITECTURE.md#execution-types) |
| `SOS_ALLOWED_USERS` | No | Comma-separated Slack/Discord user IDs trusted like the owner (see [Who can do what](#who-can-do-what-in-slack-and-discord)) |
| `SOS_ALLOWED_CHANNELS` | No (all) | Comma-separated Slack/Discord channel IDs the bot answers in; mentions elsewhere are ignored |
| `SOS_CHAT_RATE_LIMIT_PER_HOUR` | No (default: `30`) | Messages per user per hour (the owner is exempt; `0` disables) |

### Who can do what in Slack and Discord

Son of Steve has one owner (`SOS_OWNER_ID`, or `SOS_SLACK_JOB_OWNER` / `SOS_DISCORD_JOB_OWNER` per platform). Trusted users are the owner plus `SOS_ALLOWED_USERS`.

- **Trusted users** can use every action: create, cancel and retry jobs, query jobs and GitHub, search the knowledge base, generate images, and so on.
- **Everyone else** can only chat: by default every action except plain `reply` actions (`chat`, `no_op`) is owner-only, and owner-only actions aren't even offered to the model for their messages. Their routing prompt gets no jobs, knowledge-base or memory context, they're rate-limited, and their files aren't downloaded. A routing action can opt out with `owner_only: false` (also a checkbox in the routing editor).
- **Memory** records only the owner's own messages, so nobody else can plant "facts" in the owner's memory.
- **Thread context** from untrusted people is labeled as information, not instructions, both for routing and in the coding agent's prompt. A job created from a thread with untrusted messages always goes through plan confirmation, so the owner sees the plan before any code runs.
- The bot never pings `@channel`/`@here`/`@everyone` or groups, and on Discord an `@everyone` or role mention doesn't count as mentioning the bot.

## Which keys you need

One Anthropic key (or a gateway through `SOS_LLM_BASE_URL`) runs the coding pipeline and chat. The modules below also need an OpenAI-compatible key, and stay off until they have one. The web UI says why a module is off, its API answers 503 with the reason, and the router doesn't offer its actions. Restart the server after adding a key.

| Module | Needs |
|---|---|
| Knowledge bases | `OPENAI_API_KEY` or `SOS_EMBEDDING_API_KEY` |
| Research, memory | `OPENAI_API_KEY`, or both `SOS_EMBEDDING_API_KEY` and `SOS_RESEARCH_LLM_API_KEY` |
| Image generation | `OPENAI_API_KEY` or `SOS_IMAGE_API_KEY` |

## GitHub Hub (Sync Engine)

The GitHub Hub feature provides a MongoDB-cached view of your org's GitHub activity with background sync; see [GITHUB_HUB.md](GITHUB_HUB.md) for how it works. Configuration uses a three-tier precedence: MongoDB settings (Git → Settings in the web UI) > environment variables > defaults. Sync, the web UI and GitHub chat queries all resolve it the same way. It is **off unless both `SOS_GITHUB_TOKEN` and an org are configured**; there is no default org or team. Setting the org in the UI, or switching sync back on, starts sync without a restart; unticking "Enable background sync" pauses it. The token, chunk and interval variables have no UI setting. They and the history depth are read when sync starts, so changing them needs a restart.

| Variable | Required | Description |
|---|---|---|
| `SOS_GITHUB_TOKEN` | Only if GitHub Hub sync is used | GitHub Personal Access Token (classic PAT with `repo` + `read:org` scopes, SSO-authorized). Required for the sync engine. |
| `SOS_GITHUB_ORG` | Only if GitHub Hub sync is used | GitHub organization slug. No default; sync stays off without it. |
| `SOS_GITHUB_TEAM_SLUG` | No | GitHub team slug within the org, used by team queries and recaps |
| `SOS_GITHUB_USERNAME` | No | GitHub username for "my" queries. Without it (or a Settings value), the web UI's "Me" scope uses the token owner's login |
| `SOS_GITHUB_HISTORY_DAYS` | No (default: `365`) | How many days of history to backfill |
| `SOS_GITHUB_CHUNK_DAYS` | No (default: `28`) | Size of each backfill chunk in days |
| `SOS_GITHUB_CHUNK_EPOCH` | No (default: `2024-01-01`) | Epoch anchor date for deterministic chunk boundaries |
| `SOS_GITHUB_SYNC_ENABLED` | No (default: `true` once an org is set) | Set to `false` to keep background sync off |
| `SOS_GITHUB_SYNC_HOT_INTERVAL` | No (default: `900`) | Seconds between hot syncs (open PRs) |
| `SOS_GITHUB_SYNC_WARM_INTERVAL` | No (default: `3600`) | Seconds between warm syncs (org/team membership) |

## Knowledge Base (Embeddings)

| Variable | Required | Description |
|---|---|---|
| `SOS_EMBEDDING_PROVIDER` | No (default: `openai`) | Read and logged only: `openai` and `openai_compatible` behave the same. Any OpenAI-compatible API works through `SOS_EMBEDDING_BASE_URL`. |
| `SOS_EMBEDDING_MODEL` | No (default: `text-embedding-3-small`) | Embedding model name. Takes effect after a restart, and existing knowledge bases aren't re-embedded: re-create them after a change ([details](KNOWLEDGE_BASES.md#changing-the-embedding-model)) |
| `SOS_EMBEDDING_API_KEY` | Only if KB is used | API key for the embedding provider. Falls back to `OPENAI_API_KEY` if not set. |
| `SOS_EMBEDDING_BASE_URL` | No | Custom base URL for the embedding API (e.g., a LiteLLM proxy). Defaults to `https://api.openai.com/v1`. |
| `SOS_EMBEDDING_DIMENSIONS` | No | Optional dimension override passed to the embedding API (for models that support configurable output dimensions). |
| `SOS_KB_STORAGE_DIR` | No | Directory for LanceDB vector data and SQLite FTS5 keyword indexes. Defaults to `$SOS_WORKSPACE_ROOT/kb`, or `.sos-kb` in the server's working directory. Each KB gets a LanceDB table `kb_<kb_id>` and a file `fts_<kb_id>.sqlite` in this directory, with hyphens in the id replaced by underscores. |
| `SOS_KB_MAX_UPLOAD_MB` | No (default: `50`) | Maximum size of a single uploaded file. Uploads are streamed to a staging directory (`<os tmpdir>/sos-kb-uploads`) rather than held in memory; larger files are rejected with HTTP 413. |
| `SOS_KB_MAX_FILES_PER_UPLOAD` | No (default: `50`) | Maximum number of files in one upload request; more are rejected with HTTP 400. Zip large folders or upload in batches. |
| `SOS_KB_MAX_EXTRACTED_MB` | No (default: `500`) | Maximum total bytes extracted from a single `.zip`/`.tar`/`.tar.gz`/`.tgz` archive (tar must be POSIX ustar, uncompressed or gzip). Checked before extraction (declared zip sizes, decompressed tar stream size) and again on what landed on disk. |
| `SOS_KB_MAX_ARCHIVE_ENTRIES` | No (default: `5000`) | Maximum number of entries (files + directories) in a single archive. Archives containing absolute paths, `..` segments, symlinks/hard links or special files are rejected outright. |
| `SOS_RAPTOR_AUTO_BUILD_DELAY_SECONDS` | No (default: `120`) | Quiet period after the last upload or document removal before a knowledge base's RAPTOR tree is rebuilt automatically. Each upload or removal restarts the timer. |

RAPTOR summary trees are rebuilt from scratch: the previous summary levels are replaced, never mixed with new ones. A failed summarization call fails the build and records the error, instead of quietly storing raw chunk excerpts as "summaries". After uploads and document removals, a rebuild is scheduled once they go quiet (`SOS_RAPTOR_AUTO_BUILD_DELAY_SECONDS`), so a burst of uploads leads to one rebuild instead of one per upload. Removing a document also deletes the knowledge base's summaries at once, and a build already running stops, so removed text leaves search right away. Automatic rebuilds call the research LLM once per cluster. Builds interrupted by a restart are marked as such at startup. See [RAPTOR](KNOWLEDGE_BASES.md#raptor).

Vector search (knowledge base and memory) uses **cosine similarity**, from 0 (unrelated) to 1 (same direction). Every similarity setting means that: a KB's `min_similarity_score` (default 0.3), the research strategies' thresholds, and the memory thresholds. Earlier versions converted LanceDB's default L2 distance with `1/(1+d)`, which gave even unrelated text about 0.33, so thresholds below that let everything through. Existing vector data doesn't need re-indexing.

## Research Pipeline (LLM)

The research pipeline uses a separate, typically cheaper LLM at an OpenAI-compatible endpoint: for query analysis, HyDE, reranking and grading, query reformulation, reasoning, the agent loop and its tools, `kb_search` answers, and KB-enriched image prompts (chunk filtering and the rewrite). It is independent of the main LLM provider used for Slack/chat routing, and doesn't use the provider settings in `model-config.yaml`. RAPTOR summaries and the memory pipelines use the same key and base URL with their own model roles. How research works: [RESEARCH_PIPELINE.md](RESEARCH_PIPELINE.md).

| Variable | Required | Description |
|---|---|---|
| `SOS_RESEARCH_LLM_MODEL` | No (default: `gpt-4.1-mini`) | Model for research reasoning calls, at `SOS_RESEARCH_LLM_BASE_URL` (OpenAI by default). To use Claude, point the base URL at a gateway such as LiteLLM. |
| `SOS_RESEARCH_LLM_API_KEY` | Only if research pipeline is used | API key for the research LLM. Falls back to `OPENAI_API_KEY` if not set. |
| `SOS_RESEARCH_LLM_BASE_URL` | No (default: `https://api.openai.com/v1`) | Base URL for the research LLM API (e.g., a LiteLLM proxy). |
| `SOS_RESEARCH_LLM_TEMPERATURE` | No (default: not sent) | Temperature for research LLM calls. Leave unset for Claude models, which reject sampling parameters. |
| `SOS_RESEARCH_LLM_MAX_TOKENS` | No (default: `2048`) | Max output tokens per research LLM call. |

A research model changed on the Models page, or in `model-config.yaml`, applies to the next call without a restart. The model can also be overridden per run via the Research Playground's model field or `config_overrides.model` in API calls. Other `config_overrides` are limited to the five stage toggles, the budgets (`max_iterations`, `max_llm_calls`, `max_retrieval_calls`, `max_wall_time_ms`) and the retrieval settings (`max_chunks_per_query`, `min_similarity_score`, `dedup_threshold`), clamped to safe ranges (for example at most 30 LLM calls, 10 iterations and 120 s of wall time); see [Overrides](RESEARCH_PIPELINE.md#overrides). LLM calls made inside agent tools count toward the agent's budget, though not toward its reported metrics. Research, embedding and reranker HTTP calls time out (120 s, 60 s and 30 s).

## Model Configuration

Model assignments are centralized in `src/shared/modelConfig.ts`. Each role can be overridden via its dedicated environment variable:

| Variable | Default | Description |
|---|---|---|
| `SOS_LLM_MODEL` | `claude-haiku-5-5` | Slack/chat message routing, intent classification, and tool-calling |
| `SOS_TITLE_MODEL` | (inherits `SOS_LLM_MODEL`) | Job and chat conversation title generation |
| `SOS_RESEARCH_LLM_MODEL` | `gpt-4.1-mini` | Research pipeline reasoning calls |
| `SOS_RAPTOR_MODEL` | (inherits `SOS_RESEARCH_LLM_MODEL`) | RAPTOR tree cluster summarization |
| `SOS_IMAGE_MODEL` | `gpt-image-1` | Image generation model |
| `SOS_IMAGE_API_KEY` | Falls back to `OPENAI_API_KEY` | API key for the image generation provider (OpenAI-compatible) |
| `SOS_IMAGE_BASE_URL` | `https://api.openai.com/v1` | Base URL for the image generation API |
| `SOS_EMBEDDING_MODEL` | `text-embedding-3-small` | Vector embeddings for KB indexing and search |
| `SOS_MEMORY_MODEL` | `gpt-4.1-mini` | Memory system LLM (fact extraction, curation, reflection, evolution) |
| `SOS_CONTEXT_MODEL` | `gpt-4.1-mini` | Context reranker LLM (unified context assembly; see Unified Context Layer for its API key/base URL vars) |

Each role's default is reachable at that role's default endpoint: routing and titles use the main LLM provider (Anthropic by default), while research, memory, context and embeddings use an OpenAI-compatible endpoint (api.openai.com unless their `*_BASE_URL` is set).

You can also override model assignments via `model-config.yaml` next to `repo-registry.yaml` (or `SOS_MODEL_CONFIG`). The web UI's Models page edits it, and changes apply without a restart. It isn't tracked in git; see `model-config.example.yaml`. **File overrides take highest precedence** (YAML file > env var > hardcoded default), and the server logs a warning when a file value overrides a different env var:

```yaml
routing: claude-sonnet-5-5
titleGeneration: claude-haiku-5-5
research: gpt-4.1-mini
embedding: text-embedding-3-small
```

Cost estimates (used only when a provider doesn't report cost) know current Claude pricing, including Opus 5.5 ($4/$20 per million tokens), Sonnet 5.5 ($2/$10) and Haiku 5.5 ($0.10/$0.50).

The active model registry is exposed via `GET /api/web/models` and logged at server startup.

## Unified Context Layer

The unified context assembly layer (`src/server/context/`) searches both Knowledge Bases and Memory in parallel. When both return results, an LLM reranker cross-ranks them and judges whether they suffice; if they don't, it runs one `deep` research pass. With results from only one source, or without a reranker key, items are sorted by their raw search scores and nothing escalates. The assembled context is injected into the system prompt via the `{CONTEXT}` placeholder. See [CONTEXT_ASSEMBLY.md](CONTEXT_ASSEMBLY.md).

| Variable | Default | Description |
|---|---|---|
| `SOS_CONTEXT_RERANKER_ENABLED` | `true` | Enable the LLM listwise reranker for cross-source ranking when both KB and Memory return results |
| `SOS_CONTEXT_DEEP_ENABLED` | `true` | Allow automatic escalation to deep research when the reranker assesses context as insufficient |
| `SOS_CONTEXT_MAX_TOKENS` | `3500` | Shared token budget for the final context string injected into the system prompt |
| `SOS_CONTEXT_MAX_CANDIDATES_PER_SOURCE` | `5` | Maximum number of candidate items to feed to the reranker from each source (KB, Memory) |
| `SOS_CONTEXT_MAX_CONTENT_CHARS_RERANKER` | `800` | Maximum character length per candidate in the reranker prompt (content is truncated beyond this) |
| `SOS_CONTEXT_LLM_API_KEY` | Falls back to `OPENAI_API_KEY` | API key for the context reranker LLM. `SOS_RESEARCH_LLM_API_KEY` is not used here |
| `SOS_CONTEXT_LLM_BASE_URL` | `https://api.openai.com/v1` | Base URL for the context reranker LLM API |

The two switches are on only for the exact value `true`. `SOS_CONTEXT_DEEP_ENABLED=false` turns escalation off for every caller, including `POST /api/worker/context` requests that send `allowDeep: true`.

Retrieved knowledge-base and memory text, the reranker's candidates and the user profile are always wrapped in a `<retrieved_context>` block labeled as data, not instructions, before they reach an LLM.

| Variable | Default | Description |
|---|---|---|
| `SOS_JOB_KB_CONTEXT` | `false` | (Worker) add knowledge-base and memory context to coding-job and plan-job prompts. Off by default, because retrieved text can include documents, chat or PRs written by other people |

The reranker model can also be overridden via `model-config.yaml`:

```yaml
context: gpt-4.1-mini
```

## Memory System

The memory system learns from the owner's chat interactions (Slack and Discord mentions from the owner, and every web chat message) and injects relevant memories and a user profile into later prompts. It needs the embedding and LLM keys above. Configuration uses environment variables with sensible defaults; settings saved in the web UI's Memory tab override them, are validated against these keys and types, and take effect immediately (including the on/off switch). Saving stores every value as an override; **Reset to Defaults** (`DELETE /api/web/memory/config`) removes them all. [MEMORY.md](MEMORY.md) describes the pipelines, search and storage in detail.

Memory belongs to the owner. The web API derives the owner from server config (the Slack owner, else the Discord owner, else `owner` on a web-only install) and never from a request body; a request may only pick among the owner's own IDs. The fact extractor may update or invalidate only memories it was shown for that owner.

| Variable | Default | Description |
|---|---|---|
| `SOS_MEMORY_ENABLED` | `true` | Enable/disable the entire memory system |
| `SOS_MEMORY_MODEL` | `gpt-4.1-mini` | LLM model for fact extraction, curation, reflection, and evolution (the `memory` role; `model-config.yaml` takes precedence) |
| `SOS_MEMORY_RETRIEVAL_MAX_MEMORIES` | `8` | Max memories injected into the legacy `{MEMORY_CONTEXT}`, and the default `limit` of `POST /api/web/memory/search`. The default `{CONTEXT}` path takes `SOS_CONTEXT_MAX_CANDIDATES_PER_SOURCE` memories instead |
| `SOS_MEMORY_RETRIEVAL_MAX_TOKENS` | `1500` | Token budget for the legacy `{MEMORY_CONTEXT}` only; `{CONTEXT}` shares `SOS_CONTEXT_MAX_TOKENS` |
| `SOS_MEMORY_RETRIEVAL_MIN_SCORE` | `0.3` | Minimum composite score for a memory to be returned by any memory search |
| `SOS_MEMORY_RECENCY_HALFLIFE_DAYS` | `30` | Half-life (in days) for the recency decay function in composite scoring |
| `SOS_MEMORY_EXTRACTION_MIN_TURNS` | `1` | Not used |
| `SOS_MEMORY_EXTRACTION_SKIP_ACTIONS` | `no_op` | Comma-separated routed actions to skip extraction for |
| `SOS_MEMORY_EXTRACTION_MAX_FACTS` | `5` | Number of facts the extraction prompt asks for at most (a prompt instruction, not enforced) |
| `SOS_MEMORY_WEIGHT_SIMILARITY` | `0.45` | Weight for vector similarity in composite scoring (sum of all weights should be 1.0) |
| `SOS_MEMORY_WEIGHT_RECENCY` | `0.20` | Weight for recency in composite scoring |
| `SOS_MEMORY_WEIGHT_IMPORTANCE` | `0.20` | Weight for importance in composite scoring |
| `SOS_MEMORY_WEIGHT_ACCESS` | `0.15` | Weight for access frequency in composite scoring |
| `SOS_MEMORY_EVOLUTION_ENABLED` | `true` | Enable A-MEM-style memory linking and evolution |
| `SOS_MEMORY_EVOLUTION_MAX_NEIGHBORS` | `5` | Max neighbors to consider for linking when a memory is created/updated |
| `SOS_MEMORY_EVOLUTION_LINK_THRESHOLD` | `0.6` | Minimum similarity for creating a memory link |
| `SOS_MEMORY_REFLECTION_ENABLED` | `true` | Enable periodic reflection and user profile synthesis |
| `SOS_MEMORY_REFLECTION_INTERVAL_HOURS` | `24` | Minimum hours between reflection runs per owner |
| `SOS_MEMORY_REFLECTION_MIN_EPISODES` | `10` | Episodes needed for a reflection run: new since the last run for scheduled runs, any of the latest 200 for manual runs |
| `SOS_MEMORY_SIGNAL_DELAY_MS` | `300000` | Age (ms) at which an episode's feedback signals are collected, once (default: 5 min) |
| `SOS_MEMORY_SIGNAL_NO_RESPONSE_TIMEOUT_MS` | `1800000` | Timeout (ms) for detecting "no response" signal (default: 30 min) |
| `SOS_MEMORY_STORAGE_DIR` | `$SOS_WORKSPACE_ROOT/memory` (or `.sos-memory` in the project root if no workspace root) | Directory for memory LanceDB vector data and SQLite FTS5 keyword indexes |

The memory model can also be overridden via `model-config.yaml`:

```yaml
memory: gpt-4.1-mini
```

Memory configuration can also be edited at runtime via `PUT /api/web/memory/config`, which persists overrides to MongoDB (merged with env var defaults).

## Routing Config: Research Strategy

`routing-config.yaml` accepts two optional top-level fields for the **legacy** `{KB_CONTEXT}` placeholder. The Research page's Global Research Config card edits them.

```yaml
kb_research_strategy: "simple"  # "simple", "deep", or "agent"; omit for a plain KB search
kb_context_max_tokens: 2000     # KB context budget at 4 characters per token (default 2000)
```

They apply only when the system prompt template has no `{CONTEXT}` placeholder (or unified context assembly fails). Then, for every trusted chat message on Slack, Discord or web chat, the router runs research with that strategy (scopes `chat` and `all`), cuts its context to the budget, and fills `{KB_CONTEXT}`; if research fails it falls back to a plain KB search. The shipped template uses `{CONTEXT}`, which unified context assembly fills (its budget is `SOS_CONTEXT_MAX_TOKENS`), so these fields have no effect by default. See [Legacy KB context](RESEARCH_PIPELINE.md#legacy-kb-context-and-the-research-page-settings).

## Worker

The worker reads from the same `.env` file.

| Variable | Required | Description |
|---|---|---|
| `SOS_API_BASE_URL` | No (default: `http://127.0.0.1:` + `SOS_SERVER_PORT`) | Server URL. Set it when the worker runs on another machine |
| `SOS_INTERNAL_API_TOKEN` | **Yes** | Same token as server |
| `SOS_OWNER_ID` | No (default: `owner`) | Same value as the server. Workers only claim jobs queued under it |
| `SOS_NODE_ID` | No (default: `local`) | Identifier for this machine |
| `SOS_POLL_INTERVAL_SECONDS` | No (10) | Poll interval |
| `SOS_LEASE_SECONDS` | No (120) | Lease duration per claim. The worker renews it every 15 s while it works (including during clones and test runs), so it only expires if the worker dies or hangs |
| `SOS_WORKSPACE_ROOT` | **Yes** | Directory for clones/worktrees |
| `SOS_REPO_REGISTRY` | **Yes** | Path to `repo-registry.yaml` |
| `SOS_MAX_CI_FIX_ATTEMPTS` | No (2) | Max CI fix attempts |
| `SOS_MAX_RUNTIME_MINUTES` | No (60) | Max job runtime |
| `SOS_REQUIRE_LOCAL_TESTS_BEFORE_PR` | No (false) | Require local tests pass before PR |
| `SOS_TEST_LEVEL_DEFAULT` | No (`fast`) | Default test level: `fast`/`full`/`none` |
| `SOS_PR_COMMENT_AUTHORS` | No (`collaborators`) | Whose PR review comments a respond-to-comments job acts on: `collaborators` (repo owner, org members, collaborators) or `all` |

### Agent containment

The worker runs Claude Code with least privilege, because its instructions come from chat messages, thread context and PR comments written by other people:

- **Environment allowlist.** The `claude` process (and every command it runs) gets only `PATH`, `HOME`, locale/temp/proxy variables, and Claude Code's own auth/provider settings (`ANTHROPIC_*`, `CLAUDE_CODE_*`, Bedrock/Vertex credentials). Slack, Discord, MongoDB, OpenAI, GitHub and `SOS_*` secrets never reach it. Pushing and opening PRs happen in the worker, outside the agent.
- **Local checks get no credentials.** The worker runs your repo's lint and test commands itself, outside the sandbox, and the agent may have edited what they execute. They get the same allowlist without Claude's credentials. They can still read your files and reach the network, so run workers for repositories you don't fully trust on a separate machine.
- **No `--dangerously-skip-permissions`.** Coding runs use `--permission-mode acceptEdits` with Claude Code's [Bash sandbox](https://code.claude.com/docs/en/sandboxing): commands write only inside the worktree (plus package-manager caches), reach only package registries and GitHub, and can't read `~/.ssh`, `~/.aws`, `~/.config/gh` and similar. Planning and review-comment runs are read-only (`--permission-mode dontAsk` with `Read`, `Grep`, `Glob`, `LS`). The sandbox needs macOS, Linux or WSL2; if it can't start, the run fails instead of running unsandboxed.
- **No configuration from the checked-out branch.** Only your user settings load (`--setting-sources user`), and only the MCP servers from `repo-registry.yaml` (`--strict-mcp-config`). A PR branch can't add hooks, permissions or MCP servers.
- **Nothing raw is posted.** PR comment replies use Claude's closing summary, not the transcript, and every PR body, review, reply and job summary is scrubbed of known token formats and the values of secret-looking environment variables.

| Variable | Default | Description |
|---|---|---|
| `SOS_AGENT_PERMISSIONS` | `sandbox` | `bypass` restores `--dangerously-skip-permissions`. Only for workers in a disposable VM with nothing worth stealing: the agent can then read the worker's own tokens (see [Workers in a container or VM](#workers-in-a-container-or-vm)) |
| `SOS_AGENT_ALLOWED_DOMAINS` | (registries + GitHub) | Extra comma-separated hosts sandboxed commands may reach (e.g. a private registry) |
| `SOS_AGENT_ALLOW_WRITE` | (package caches) | Extra comma-separated paths sandboxed commands may write |
| `SOS_AGENT_ENV_PASSTHROUGH` | (none) | Extra comma-separated env var names to pass to the agent and to local checks (e.g. `NPM_TOKEN`). Server secrets are dropped even if listed |

### The server in a container

`docker compose --profile app up -d --build` runs the server next to MongoDB, with the UI at <http://localhost:3000> (or `SOS_SERVER_PORT`). It reads `.env`, but always uses the `mongo` service, keeps its data (knowledge bases, memory, routing and model config) in the `server-data` volume, and starts no worker. Run a worker on the host with `npm run worker`, or add `--profile worker`; for a worker container talking to this one, set `SOS_WORKER_API_BASE_URL=http://server:3000`.

### Workers in a container or VM

Workers run fine on your own machine. Run them somewhere else when you want job code, including a repository's tests and install scripts, kept off it.

**Container.** With the server running on the host:

```bash
# .env: a GitHub token that can push to your repos and open pull requests
GH_TOKEN=github_pat_...

SOS_WORKER_PROCESSES=0 npm start            # so the server starts no worker of its own
docker compose --profile worker up -d --build
docker compose --profile worker logs -f worker
```

- The container gets the Anthropic key, the GitHub token and the internal API token. Slack, Discord and MongoDB settings stay out of it. To pass more, such as a variable an MCP server needs, add it to `environment` in `docker-compose.yml`.
- `git@github.com:` URLs in `repo-registry.yaml` are cloned over HTTPS with `GH_TOKEN`. Use a fine-grained token limited to the repos you registered.
- Clones live in the `workspace` volume. Commits use `SOS_GIT_NAME` and `SOS_GIT_EMAIL`.
- The container reaches the server at `http://host.docker.internal:` + `SOS_SERVER_PORT`. Set `SOS_WORKER_API_BASE_URL` if it's elsewhere.
- On Linux the container can't reach a server bound to `127.0.0.1`. Set `SOS_SERVER_HOST` to the Docker bridge address (usually `172.17.0.1`).
- The image is large (about 3 GB) and has Node.js and Git only. If your repos need other tools for their tests, add them to `Dockerfile.worker`.

**Keep the sandbox on in a container.** The agent runs as the same user as the worker, so with `SOS_AGENT_PERMISSIONS=bypass` its commands can read the worker's GitHub and API tokens from `/proc`. The sandbox hides them. It needs user namespaces, so the compose file turns off Docker's seccomp, AppArmor and masked-path defaults for this container and drops all capabilities instead.

**VM.** Install Node.js 22, Git, the GitHub CLI, Claude Code, `bubblewrap` and `socat`, then set the four required values plus `SOS_API_BASE_URL` in `.env`. Run `npm run doctor` (its MongoDB check fails on a worker-only machine, which is fine) and `npm run worker`. The worker only makes outgoing requests to the server. If the server is on another machine, put TLS or a private network in front of it: the API token is sent with every request.

## MCP Servers

You can give Claude CLI access to [MCP (Model Context Protocol)](https://modelcontextprotocol.io/) servers during job execution. This lets Claude interact with external tools like Linear, Sentry, databases, etc.

MCP servers are configured in `repo-registry.yaml` at two levels:

- **Global** — top-level `mcp_servers:` block, available to all repos
- **Per-repo** — under each repo's `mcp_servers:` block, merged with global (repo overrides by name)

### Supported transports

| Transport | Fields | Description |
|---|---|---|
| `stdio` | `command`, `args`, `env` | Spawns a local process (most common) |
| `http` | `url`, `headers` | Connects to a remote HTTP MCP server |
| `sse` | `url`, `headers` | Connects to a remote SSE MCP server |

### Environment variable interpolation

String values in `env`, `url`, and `headers` support `${VAR}` placeholders that are resolved from `process.env` at registry load time. Store secrets in your `.env` file and reference them in the YAML:

```yaml
mcp_servers:
  linear:
    transport: stdio
    command: npx
    args: ["-y", "@anthropic/linear-mcp-server"]
    env:
      LINEAR_API_KEY: "${LINEAR_API_KEY}"
```

### Tool filtering

Use `allowed_tools` to expose only a subset of an MCP server's tools to Claude. This reduces prompt bloat and limits blast radius. Omit to expose all tools.

```yaml
mcp_servers:
  linear:
    transport: stdio
    command: npx
    args: ["-y", "@anthropic/linear-mcp-server"]
    allowed_tools:
      - search_issues
      - get_issue
```

### Example: global + per-repo

```yaml
# Global — all repos get this
mcp_servers:
  github-notifications:
    transport: stdio
    command: npx
    args: ["-y", "@anthropic/github-mcp-server"]
    env:
      GITHUB_TOKEN: "${GITHUB_TOKEN}"

repos:
  my-api:
    clone: "git@github.com:yourorg/my-api.git"
    default_branch: "main"
    mcp_servers:
      sentry:
        transport: http
        url: "https://mcp.sentry.dev/mcp"
        headers:
          Authorization: "Bearer ${SENTRY_AUTH_TOKEN}"
```

In this example, `my-api` jobs get both `github-notifications` (global) and `sentry` (repo-level).

### Security note

MCP servers are started by Claude Code itself, outside the Bash sandbox, so they run with the worker's user permissions. The `allowed_tools` whitelist is the primary guardrail for limiting what MCP tools can do. Their resolved config (including `${VAR}` secrets) is written with mode `0600` and is unreadable to the agent's tools.
