# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

A pass over the knowledge layer and the GitHub Hub, after auditing the docs against the code. Bugs it found that aren't fixed yet are [open issues](https://github.com/SteveVitali/SonOfSteve/issues?q=is%3Aissue+is%3Aopen+label%3Abug), and each subsystem doc lists them under "Known limits".

### Security

- Retrieved knowledge-base text, memories, profiles, PR titles and descriptions are wrapped as untrusted data in every prompt that uses them, including research, the context reranker, memory pipelines and GitHub recaps ([#70](https://github.com/SteveVitali/SonOfSteve/pull/70), [#73](https://github.com/SteveVitali/SonOfSteve/pull/73), [#74](https://github.com/SteveVitali/SonOfSteve/pull/74), [#76](https://github.com/SteveVitali/SonOfSteve/pull/76)).
- `wrapUntrustedContext` skips only blocks it produced itself, so text can't skip wrapping by imitating a wrapper ([#79](https://github.com/SteveVitali/SonOfSteve/pull/79)).
- System prompt placeholders are filled literally, in one pass, so retrieved text can't expand `$&`-style patterns or other placeholders ([#80](https://github.com/SteveVitali/SonOfSteve/pull/80)).
- `owner_only` in the routing config is honoured. It was ignored, so a reply action marked owner-only stayed open to everyone ([#145](https://github.com/SteveVitali/SonOfSteve/pull/145)).
- Error text in chat replies is redacted, put on one line and capped at 300 characters ([#81](https://github.com/SteveVitali/SonOfSteve/pull/81)).
- Research replies never post raw chunks ([#74](https://github.com/SteveVitali/SonOfSteve/pull/74)). Plan jobs get knowledge context only with `SOS_JOB_KB_CONTEXT=true`, and untrusted thread messages are marked in job prompts ([#72](https://github.com/SteveVitali/SonOfSteve/pull/72)).

### Fixed

- **Development:** `npm run test:coverage` works. Its coverage provider, `@vitest/coverage-v8`, wasn't installed ([#155](https://github.com/SteveVitali/SonOfSteve/pull/155)).
- **Jobs:** the worker's lint and test run and the self-review pass also run when the agent commits its work itself. They were skipped, so `SOS_REQUIRE_LOCAL_TESTS_BEFORE_PR` didn't apply either ([#150](https://github.com/SteveVitali/SonOfSteve/pull/150)).
- **Jobs:** the summary's file stats cover the whole branch. They showed only the last commit, which after a review or CI fix left out the agent's own changes ([#153](https://github.com/SteveVitali/SonOfSteve/pull/153)).
- **Context assembly:** the memory settings in the UI are honoured, and deep escalation is capped ([#70](https://github.com/SteveVitali/SonOfSteve/pull/70)).
- **Memory:** Reset, Show invalidated, manual reflection and tag search work ([#71](https://github.com/SteveVitali/SonOfSteve/pull/71)).
- **Research:** model changes apply to the next run without a restart ([#74](https://github.com/SteveVitali/SonOfSteve/pull/74)).
- **Knowledge bases:** image generation works, `SOS_RAPTOR_MODEL` is honoured, and removed documents leave search ([#75](https://github.com/SteveVitali/SonOfSteve/pull/75)).
- **GitHub Hub:**
  - Chat honours the Settings page, parses date ranges, and neutralizes markup in PR titles ([#76](https://github.com/SteveVitali/SonOfSteve/pull/76)).
  - The hot-sync cursor is the run's start time, so PRs updated during a run aren't skipped. The sync status and settings pages report what's true, and scopes no longer fall back to the whole org without saying so ([#77](https://github.com/SteveVitali/SonOfSteve/pull/77)).
  - PR details are refreshed when PRs change, capped backfill windows are split by date, and PRs merged while sync was down are caught ([#78](https://github.com/SteveVitali/SonOfSteve/pull/78)).

### Documentation

- Reference docs for [knowledge bases](docs/KNOWLEDGE_BASES.md), the [research pipeline](docs/RESEARCH_PIPELINE.md), [context assembly](docs/CONTEXT_ASSEMBLY.md), [memory](docs/MEMORY.md) and the [GitHub Hub](docs/GITHUB_HUB.md) replace the design documents, with every claim checked against the code ([#144](https://github.com/SteveVitali/SonOfSteve/pull/144)).
- The README describes each subsystem, with its mechanisms and parameters.
- The knowledge layer is described by what it needs, not as experimental ([#68](https://github.com/SteveVitali/SonOfSteve/pull/68)).
- Screenshots of the Jobs, Knowledge, Research, Chats and Memory tabs in the README, from a demo built on this repo's own docs.
- API: creating a chat returns the conversation with `conversation_id`, not `id`.
- A final check of the old docs against the new: CONTRIBUTING's recipes name every list a new research strategy, LLM provider, CI provider or job field must join; it no longer says the logger redacts env values or that web chat gets every job event. SECURITY covers where keys live and Atlas network access. ARCHITECTURE describes repo hints and per-job CI fixes as they work.

## 0.1.0 (2026-12-03): the first public release

### Ways in

- Slack (Socket Mode), Discord, and chat in the web UI, all through one message router.
- Routing by one LLM tool call over a YAML catalog of 15 actions and 14 execution types. Haiku 5.5 is the default routing model. Actions and their parameters, reply templates and the bot's persona are in `routing-config.yaml`, editable in the Routing tab.
- Actions with side effects are owner-only by default. `SOS_ALLOWED_USERS` extends trust, `SOS_ALLOWED_CHANNELS` limits channels, and other people can only chat, rate-limited (`SOS_CHAT_RATE_LIMIT_PER_HOUR`, 30).
- Text from untrusted people in a thread is marked as untrusted, and jobs from such threads wait for a confirmed plan.

### Jobs and the queue

- A MongoDB queue. A claim is one atomic `findOneAndUpdate`, and a lease (`SOS_LEASE_SECONDS`, 120) is renewed every 15 seconds. An expired lease makes the job claimable again, up to `SOS_JOB_MAX_ATTEMPTS` (3).
- Job types `create`, `respond_to_pr_comments`, `self_review_pr` and `add_pr_review_comments`.
- Eleven statuses, from `QUEUED` through `PLANNING`, `PENDING_CONFIRMATION`, `RUNNING`, `FIXING_CI` and `WAITING_FOR_APPROVAL` to `DONE`, `FAILED`, `CANCELED` and the soft-deleted `DELETED`. `BLOCKED` holds a job while another job works on the same PR.
- Plans: a read-only Claude session writes a plan, and the job waits for confirmation. Cancel stops at the worker's next checkpoint. Retry creates a linked job (`parent_task_id`). Promote marks a draft PR ready.

### Workers

- A pool of Git worktrees per repository (`max_worktrees`), claimed with on-disk locks. A light clean keeps ignored build caches between jobs.
- Claude Code runs in its Bash sandbox with an allowlisted environment. It writes only to its worktree and package caches, can't read credential directories, and loads no settings, hooks or MCP servers from the checked-out branch.
- Lint and test commands from the repo registry run as argument arrays, with a smaller environment and no credentials.
- A self-review pass over the diff, then commit, push and a pull request, a draft by default.
- A CI fix loop on GitHub Actions results, with the end of the failed logs (`SOS_MAX_CI_FIX_ATTEMPTS`, 2). Runs stop at `SOS_MAX_RUNTIME_MINUTES` (60).
- Answers PR review comments: Claude works through the unresolved threads one at a time, with a commit for each thread it changes code for and a reply in each thread. By default only collaborators' comments count as instructions (`SOS_PR_COMMENT_AUTHORS`).
- Workers register with the server and stream Claude's output over a WebSocket. The server can spawn workers (`SOS_WORKER_PROCESSES`), and workers can run in a container or VM.

### Knowledge bases

- Uploads of files, folders and archives (`.zip`, `.tar`, `.tar.gz`, `.tgz`), streamed to disk, with per-file progress. Text, Markdown, code and PDFs are extracted, and limits on size, file count and archive expansion are configurable.
- Heading-aware chunking (512 estimated tokens by default), with a breadcrumb header of path and section embedded with each chunk.
- One LanceDB table and one SQLite FTS5 index per knowledge base, on local disk. Embeddings from any OpenAI-compatible endpoint (`text-embedding-3-small` by default).
- Hybrid search: 25 vector and 25 BM25 candidates fused by Reciprocal Rank Fusion (k = 60). Scopes decide which bases chat, jobs and research see.
- RAPTOR summary trees: k-means clustering (k = ⌈n / 8⌉) and LLM summaries level by level, stored next to the chunks. Builds are scheduled after uploads, and the Knowledge tab draws the tree.

### Research

- Three strategies built on HyDE query expansion, LLM reranking and CRAG-style grading: `simple` (one round), `deep` (adds decomposition, step-back queries and IRCoT-style follow-up rounds), and `agent` (a ReAct loop with seven tools).
- Per-run budgets for rounds, LLM calls, retrieval calls and time.
- Every run is saved as a session. The Research tab replays sessions, compares strategies, and streams runs live as NDJSON.

### Context assembly

- Knowledge bases and memory searched in parallel and normalized into one item type.
- An LLM ranks both sources together and judges whether they answer the query. If they don't, one `deep` research pass runs on its follow-up queries.
- One token budget (`SOS_CONTEXT_MAX_TOKENS`), and the result wrapped as untrusted. It fills `{CONTEXT}` in the routing prompt, and coding and plan jobs can use it with `SOS_JOB_KB_CONTEXT=true`.

### Memory

- The owner's chat interactions recorded as episodes, after the reply, and five background pipelines that learn from them: fact extraction with Mem0-style ADD, UPDATE, DELETE and NOOP curation; implicit feedback signals; reflection; a profile; and A-MEM-style linking and evolution.
- Hybrid memory search, ranked by similarity (0.45), recency with a 30-day half-life (0.20), importance (0.20) and access count (0.15).
- The Memory tab: memories, episodes, the profile, stats, and every setting.

### GitHub Hub

- A MongoDB copy of one org: teams and members, pull requests with review and comment detail, and daily contributions.
- A priority-queue sync engine: a hot sync every 15 minutes, org and contribution syncs hourly, and a backfill in 28-day chunks. It keeps a REST budget (5,000 requests an hour) and a Search token bucket (30 a minute).
- The Git tab: pull requests scoped to me, my team or my org; contribution charts and a leaderboard; a sync dashboard; settings; and the repo registry editor.
- Chat questions about PRs and reviews, and weekly or team recaps, answered from the copy.

### Images

- `generate_image` with an OpenAI-compatible image model (`gpt-image-1` by default), with the prompt optionally enriched from the knowledge bases. Images show in web chat and are posted to Slack and Discord.

### Web UI

- Tabs for Chats, Jobs, Git, Workers, Knowledge, Research, Memory, Routing and Models. Jobs show timelines, PRs, CI, cost and live agent output.
- A model for each role (routing, titles, research, RAPTOR, embeddings, images, memory, context), changeable without a restart and saved to `model-config.yaml`.

### Setup and operations

- Runs on one Anthropic key. The knowledge layer needs an OpenAI-compatible key as well, and the GitHub Hub a GitHub token and org.
- `npm run doctor` checks the setup. MongoDB runs from `docker compose`, and the server can run in a container too.
- The server listens on loopback. Every `/api` route needs a token except the health check and generated images. `SOS_WEB_TOKEN` gives browsers their own token, and optional Basic auth can sit in front.
- PR text, reviews and replies are scrubbed of secrets before they're posted.

### Evals

- A routing eval of 45 cases, run 3 times each: Haiku 5.5 and Sonnet 5.5 both scored 135/135.
- A retrieval eval on SciFact: hybrid search reached nDCG@10 0.803 and Recall@10 0.912, ahead of keyword, vector and the three research strategies.

Changes from before the first release are in [docs/design/PRE_RELEASE_CHANGES.md](docs/design/PRE_RELEASE_CHANGES.md).
