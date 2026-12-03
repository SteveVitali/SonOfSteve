# Son of Steve

<img src="docs/assets/logo.png" alt="" width="96" align="right">

[![CI](https://github.com/SteveVitali/SonOfSteve/actions/workflows/ci.yml/badge.svg)](https://github.com/SteveVitali/SonOfSteve/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](.nvmrc)

A self-hosted coding agent orchestrator with a built-in knowledge layer.

Mention it in Slack or Discord, or use the web UI. It runs Claude Code in a Git worktree on your machine, runs your checks, reviews its own diff, opens a pull request, and fixes CI failures. Around the coding loop sits a knowledge layer:
- **Knowledge bases** with hybrid vector + BM25 retrieval and RAPTOR summary trees.
- **A research pipeline** with three strategies, up to a ReAct agent.
- **Long-term memory** that learns from conversations.
- **Context assembly**, which reranks knowledge and memory together into chat replies and, if you turn it on, coding jobs.

A **GitHub Hub** keeps a synced copy of your org's pull requests for analytics and chat questions.

> **Status: alpha.** Built for one operator on a machine and network they trust. Read [the security model](#security) before connecting it to a shared channel.

**Contents:**
[Quick start](#quick-start) ·
[How it works](#how-it-works) ·
[Design choices](#design-choices) ·
[What's inside](#whats-inside) ·
[Job lifecycle](#job-lifecycle) ·
[Repo registry](#repo-registry) ·
[Evals](#evals) ·
[Security](#security) ·
[Costs](#costs) ·
[Limits](#limits) ·
[Roadmap](#roadmap) ·
[Troubleshooting](#troubleshooting) ·
[Documentation](#documentation)

## Quick start

You need:
- [Node.js 22+](https://nodejs.org)
- Docker, for MongoDB
- the [GitHub CLI](https://cli.github.com), signed in with `gh auth login`
- [Claude Code](https://code.claude.com)
- an Anthropic API key
- on Linux, `bubblewrap` and `socat` for the agent's sandbox

```bash
git clone https://github.com/SteveVitali/SonOfSteve.git
cd SonOfSteve
npm ci
docker compose up -d                                  # MongoDB on 127.0.0.1
cp .env.example .env                                  # fill in the four required values
cp repo-registry.example.yaml repo-registry.yaml      # list the repos it may work on
npm run doctor                                        # says what's missing
npm start
```

Open <http://localhost:3000> and sign in with your `SOS_INTERNAL_API_TOKEN`. Create a job from the Jobs tab, or ask for one in Chats.

`npm start` builds the UI, starts the server and spawns one worker (`SOS_WORKER_PROCESSES`). For more workers, or workers on other machines, see [CONFIGURATION](docs/CONFIGURATION.md#workers-in-a-container-or-vm). If port 3000 is taken, set `SOS_SERVER_PORT` in `.env`. To run the server in Docker as well, see [the server in a container](docs/CONFIGURATION.md#the-server-in-a-container). Newer npm versions list packages whose install scripts didn't run; nothing needs approving.

**Optional extras:**
- **Chat:** follow [Slack setup](docs/SLACK_SETUP.md) or [Discord setup](docs/DISCORD_SETUP.md).
- **The knowledge layer:** add an OpenAI-compatible key ([which keys](docs/CONFIGURATION.md#which-keys-you-need)).
- **The GitHub Hub:** add `SOS_GITHUB_TOKEN` and an org.

## How it works

```mermaid
flowchart LR
  Slack & Discord & Web[Web UI] --> Server
  Server -- routes with an LLM --> Queue[(MongoDB queue)]
  Worker -- claims with a lease --> Queue
  Worker --> Agent[Claude Code<br/>sandboxed, in a worktree]
  Worker -- git, gh --> GitHub
  GitHub -- CI results --> Worker
```

1. A message or web request comes in. An LLM picks one action from the routing config: start a job, answer a question, act on an existing job, query GitHub, generate an image, or just reply.
2. A task is queued. Complex tasks get a read-only planning run first, and wait for your confirmation.
3. A worker claims the job with a lease and renews it while it works. If the worker dies, the lease expires and another worker picks the job up.
4. The worker takes a worktree slot for the repository and runs Claude Code in it, in a sandbox.
5. It runs your lint and test commands, then a second Claude run reviews the branch's diff as a code reviewer and fixes what it finds. Both happen whether or not the agent committed its work itself.
6. It commits, pushes, and opens a pull request: a draft unless the repo's registry entry sets `draft_by_default: false`.
7. It watches GitHub Actions and makes a limited number of attempts to fix failures.
8. Progress goes to the thread and the web UI, with each Claude run's live output and cost.

For trusted senders, chat replies draw on the knowledge layer:

```mermaid
flowchart LR
  M[Message] --> CA[Context assembly]
  KB[(Knowledge bases<br/>LanceDB + SQLite FTS5)] --> CA
  MEM[(Memory)] --> CA
  CA -- "reranked, wrapped as data" --> R[Routing LLM]
  M --> R
  R --> A[Action or reply]
  A -. after the reply .-> P[Memory pipelines]
  P --> MEM
```

More in [ARCHITECTURE](docs/ARCHITECTURE.md).

## Design choices

- **A MongoDB queue with leases, not a message broker.** A claim is a single `findOneAndUpdate` whose filter decides the winner. A lease that stops being renewed expires, and the job is claimed again, up to `SOS_JOB_MAX_ATTEMPTS` times. One database also holds chat, knowledge-base metadata, memory and the GitHub copy. ([ARCHITECTURE](docs/ARCHITECTURE.md#lease-based-concurrency))
- **Pooled Git worktrees.** Each repository gets `max_worktrees` slots, claimed with on-disk locks. A light clean keeps ignored build caches between jobs, so a second job doesn't reinstall everything.
- **The agent is contained, and your repo's own commands get no credentials.**
  - Claude Code runs in its Bash sandbox with an allowlisted environment, and can write only to its worktree and package caches.
  - Lint and test commands run outside that sandbox, so they get a smaller environment without tokens.
- **Routing is one LLM tool call over a YAML catalog.** Actions, their parameters and the bot's persona live in `routing-config.yaml`, and new actions need no code for the built-in execution types. Anything with side effects is owner-only by default.
- **Draft PRs, a self-review pass, and a bounded CI-fix loop.** The default leaves a human in the loop without making them do the busywork.
- **Embedded stores for knowledge.** Each knowledge base is a LanceDB table plus a SQLite FTS5 file on local disk, and memory uses the same pair per owner. There is no vector database service to run.
- **Hybrid retrieval by default; LLM research when it helps.** On the [retrieval eval](#evals), plain hybrid search ranked best, in milliseconds. The research strategies are for questions that need several steps, and context assembly escalates to one only when its reranker says the evidence isn't enough.
- **Memory is written after the reply.** Recording and the five pipelines run in the background, so memory never delays a response.
- **GitHub data is synced, not fetched on demand.** A rate-limited engine fills MongoDB, so the PR and contribution views and chat questions never wait on GitHub or spend its rate limit.
- **Retrieved and third-party text is data.**
  - Knowledge-base chunks, memories, PR titles and descriptions, and messages from people who aren't trusted are wrapped or marked as untrusted before they reach any prompt.
  - What goes back to chat is a summary, scrubbed of secrets.

## What's inside

### Coding jobs

| Job type | What the worker does |
|---|---|
| `create` | The main pipeline above. With `plan_job`, a read-only Claude session writes a plan first, and the job waits in `PENDING_CONFIRMATION` |
| `respond_to_pr_comments` | Fetches a PR's unresolved review threads, has Claude address each one with code or an explanation, pushes, and replies in each thread. By default only comments from collaborators count as instructions |
| `self_review_pr` | Checks out an existing PR's branch, runs the self-review pass, fixes what it finds, and pushes |
| `add_pr_review_comments` | Reviews a PR and posts inline review comments with the worker's `gh` login |

- **Starting jobs:** from chat, the Jobs tab, or a PR in the Git tab.
- **Job controls:**
  - **Cancel:** the worker stops at its next checkpoint (before the agent, the push, the PR and each CI fix).
  - **Retry:** creates a new job linked by `parent_task_id`.
  - **Promote:** marks a draft PR ready for review.
- **CI fixes:** on for every job. The web form's "Enable CI fix attempts" box, or `ci_fix_enabled: false` in the API, turns them off for one job; chat can't.
- **Limits per job:** `SOS_MAX_RUNTIME_MINUTES` (60), `SOS_MAX_CI_FIX_ATTEMPTS` (2) and `SOS_JOB_MAX_ATTEMPTS` (3).
- **Shared queue:** several workers can share it, on one machine or several.
- **What the web UI shows:** each job's events, PRs, CI results, Claude cost and live agent output.

<img src="docs/assets/screenshots/job.png" width="800" alt="A finished job in the Jobs tab: the task, execution details, the draft PR link, a summary with the files changed and passing tests, and a timeline of agent, self-review, checks and CI time with per-session cost">

*A job on a demo repo: the repo's tests passed, a self-review pass ran, and the draft PR's CI passed. The coding and review sessions cost $0.35 in all.*

### Chat and routing

Every message is routed by one LLM call with tools, built from `routing-config.yaml`. The default routing model is `claude-haiku-5-5`, picked by the [routing eval](#evals).

| Action | Execution type | What it does |
|---|---|---|
| `create_job` | `create_job` | A clearly scoped coding task |
| `plan_job` | `create_job` | A complex task: plan first, then wait for confirmation |
| `confirm_job` | `job_action` | Approve a pending plan |
| `job_status`, `list_jobs` | `job_query`, `job_list` | Look up one job, or list recent ones |
| `cancel_job`, `retry_job` | `job_action` | Stop a job, or run a failed one again |
| `promote_pr` | `job_action` | Mark a job's draft PR ready for review |
| `respond_to_pr_comments` | `create_respond_job` | Address the unresolved review comments on a PR |
| `github` | `github_query` | Questions about PRs, reviews and recaps, answered from the GitHub Hub's copy |
| `generate_image` | `generate_image` | Make an image, with the prompt optionally enriched from the knowledge bases |
| `chat`, `no_op` | `reply` | Answer, or stay quiet when the message isn't for the bot |
| `leave_channel` | `leave_channel` | Leave the Slack channel when asked |
| `kb_search` (off) | `research` | Superseded by context assembly; turn it on to answer with a research run |

There is no command syntax: the routing model fills in parameters such as `repo_hint`, `test_level` (`fast`, `full` or `none`) and `reviewers` from what you write.

New actions need no code: an action, in `actions` or `custom_actions`, can use any of the 14 execution types, including four the defaults don't use (`shell`, `webhook`, `agent_task` and `dispatch`). The Routing tab edits all of it. The bot's voice, Steve, is a prompt you can change ([PERSONA](docs/PERSONA.md)).

```
@SonOfSteve fix the broken date test in my-app
@SonOfSteve plan moving the search index to OpenSearch
@SonOfSteve what's the status of 3fa2b6d4?
@SonOfSteve address the review comments on https://github.com/you/my-app/pull/99
@SonOfSteve what PRs need my review?
@SonOfSteve team recap for the last 2 weeks
```

Only the owner and `SOS_ALLOWED_USERS` can use actions with side effects. Everyone else can only chat, and gets no job, knowledge or memory context.

### Knowledge bases and hybrid search

[KNOWLEDGE_BASES](docs/KNOWLEDGE_BASES.md):
- **Ingestion.**
  - Upload files, folders or archives (`.zip`, `.tar`, `.tar.gz`, `.tgz`) from the Knowledge tab, with per-file progress streamed back.
  - Text, Markdown and code are read as text, PDFs page by page, and other binary files are skipped.
- **Chunking.**
  - Heading-aware chunks of 512 estimated tokens (about 2,048 characters) by default.
  - Split at headings, then paragraphs, then sentences, with fixed overlapping windows only for text that has no boundaries.
  - Each chunk gets a `Source: docs > api > auth.md` breadcrumb and its section heading before it's embedded, so file and folder names are searchable too.
- **Storage.** Embeddings default to `text-embedding-3-small` on any OpenAI-compatible endpoint. Each knowledge base has a LanceDB table and a SQLite FTS5 index (`porter unicode61` tokenizer).
- **Hybrid search.**
  - Takes the 25 nearest vectors (above a similarity floor) and the 25 best BM25 matches.
  - Fuses them with Reciprocal Rank Fusion, `Σ 1/(60 + rank)`. RRF uses ranks only, so cosine and BM25 scores never need calibrating against each other.
  - Search across knowledge bases first probes each one, and scopes decide which bases chat, jobs and research can see.
- **RAPTOR** ([paper](https://arxiv.org/abs/2401.18059)):
  - After uploads (debounced, 120 s by default), chunks are clustered with k-means, k = ⌈n / 8⌉.
  - Each cluster is summarized by an LLM, and the summaries are clustered and summarized again, level by level.
  - Summaries are stored as rows next to the chunks, so a broad question can match one summary instead of many scattered chunks. This is close to the paper's "collapsed tree" retrieval.
  - Removing a document drops the summaries at once and schedules a rebuild.
  - The Knowledge tab draws the tree.

<img src="docs/assets/screenshots/knowledge-raptor.png" width="800" alt="The Knowledge tab showing a four-level RAPTOR tree, with a level-2 summary about hybrid search open in the side panel">

*The RAPTOR tree for a knowledge base built from this repo's docs: 538 chunks, summarized into 68, 9 and then 2 nodes. The open level-2 summary is about hybrid search.*

### Research pipeline

[RESEARCH_PIPELINE](docs/RESEARCH_PIPELINE.md) answers a question in several LLM-guided steps:
1. Query analysis, with decomposition and a step-back question in `deep` mode.
2. Expansion with [HyDE](https://arxiv.org/abs/2212.10496).
3. Hybrid retrieval across the in-scope knowledge bases.
4. LLM reranking and [CRAG](https://arxiv.org/abs/2401.15884)-style grading, with query reformulation when grading is poor.
5. In `deep` mode, [IRCoT](https://arxiv.org/abs/2212.10509)-style reasoning that asks what is still missing and retrieves again.

The `agent` strategy gives the same operations to a [ReAct](https://arxiv.org/abs/2210.03629) tool-calling loop. Its tools: `search_kb`, `search_specific_kb`, `keyword_search`, `list_knowledge_bases`, `evaluate_relevance`, `generate_hyde`, `synthesize_answer`.

| | `simple` | `deep` | `agent` |
|---|---|---|---|
| Rounds or turns | 1 | up to 3 | up to 8 |
| LLM calls (max) | 3 | 10 | 20 |
| Time budget | 10 s | 30 s | 60 s |

Every run is saved as a session, with each stage, LLM call and search. The Research tab replays it as a timeline, compares strategies side by side, and streams runs live as NDJSON.

<img src="docs/assets/screenshots/research-deep.png" width="800" alt="The Research tab after a deep run: totals, a pipeline timeline with each stage's time and LLM calls, and the sources used">

*A `deep` run in the Research tab: each stage's time and LLM calls, then the sources it used (29 s, 5 LLM calls, $0.004).*

### Context assembly

[CONTEXT_ASSEMBLY](docs/CONTEXT_ASSEMBLY.md) decides what background a prompt gets:
1. It searches knowledge bases and memory in parallel, and normalizes both into one item type.
2. When both sources return results, one LLM call ranks them together, [RankGPT](https://arxiv.org/abs/2304.09542)-style, and judges whether they answer the query.
3. If they don't, it runs one `deep` research pass on the reranker's follow-up queries.
4. It packs the best items into one token budget (`SOS_CONTEXT_MAX_TOKENS`) and wraps them as untrusted data.

The result fills `{CONTEXT}` in the routing prompt, and the owner's profile fills `{USER_CONTEXT}`. Workers can ask for the same context for coding and plan jobs (`SOS_JOB_KB_CONTEXT=true`).

<img src="docs/assets/screenshots/chat.png" width="800" alt="Web chat: a question about how coding jobs get docs as context, answered from the knowledge base with the source doc and issue numbers cited">

*Web chat answering from the same knowledge base, citing the doc and the issues it relied on.*

### Memory

[MEMORY](docs/MEMORY.md) records the owner's chat interactions as episodes. Five background pipelines learn from them:

| Pipeline | What it does | LLM calls |
|---|---|---|
| Fact extraction | Pulls facts from each episode and decides ADD, UPDATE, DELETE or NOOP against similar memories ([Mem0](https://arxiv.org/abs/2504.19413)-style curation) | 1 per episode |
| Signals | Reads implicit feedback: thanks, corrections, rephrasing, and job outcomes | 0 |
| Reflection | Clusters recent episodes and distills higher-level insights ([Generative Agents](https://arxiv.org/abs/2304.03442)) | 1 per cluster |
| Profile | Rewrites one profile of the owner from their memories | 1 per reflection run |
| Evolution | Links related memories and updates their context ([A-MEM](https://arxiv.org/abs/2502.12110)) | 0–1 per new memory |

Memory search is hybrid too:
- LanceDB vectors and FTS5 keywords pick candidates by RRF.
- Results are ranked by a composite of similarity (0.45), recency with a 30-day half-life (0.20), importance (0.20) and access count (0.15).

The Memory tab lists, searches, edits and invalidates memories, shows episodes and the profile, and edits its settings. Only the owner's messages are recorded, and they are stored in your MongoDB and on local disk; [MEMORY](docs/MEMORY.md#privacy) covers what is kept and how to erase it.

<img src="docs/assets/screenshots/memory.png" width="800" alt="The Memory tab's list of facts extracted from web chats, each with tags, importance and confidence bars, and access counts">

*Facts the memory pipeline extracted from web chats, with tags, importance, confidence and access counts.*

### GitHub Hub

[GITHUB_HUB](docs/GITHUB_HUB.md) keeps a MongoDB copy of one GitHub org: teams and members, pull requests with review and comment detail, and daily contribution counts. A priority-queue sync engine runs:

| Task | Interval | What it does |
|---|---|---|
| Hot sync | 15 min | Open and recently updated PRs from a cursor, and a detail refresh of PRs that changed |
| Org sync | 1 h | Teams and members |
| Backfill | until done | History in fixed 28-day chunks, split by date to stay under GitHub's 1,000-result search cap |
| Contributions | 1 h | Rebuilds daily counts per person |

- **Rate limits:** the engine keeps a REST budget (5,000 requests an hour, 20% held back) and a Search token bucket (30 a minute).
- **The Git tab:** PRs scoped to me, my team or my org; contribution charts and a leaderboard; a sync dashboard with chunk progress, rate gauges and a live activity feed; and settings.
- **Chat:** questions like "what PRs need my review?" and weekly recaps are answered from the copy, with PR text wrapped as untrusted.

### Image generation

`generate_image` uses an OpenAI-compatible image model (default `gpt-image-1`). When knowledge bases are in scope, the prompt is first searched against them, and an LLM rewrites the prompt with what it found. Images appear inline in web chat and are posted to Slack and Discord.

### Web UI

| Tab | What's there |
|---|---|
| Chats | Web chat with the same routing as Slack and Discord, inline images, and which knowledge and memory were used |
| Jobs | Jobs with filters, timelines, PRs, CI, cost, live agent output; create, cancel, retry, promote |
| Git | The GitHub Hub: Pull Requests, Contributions, Sync, Repos (the registry editor), Settings |
| Workers | Running workers and their live logs; start and stop workers |
| Knowledge | Knowledge bases, uploads, the chunk browser, a search playground, RAPTOR trees |
| Research | The playground, strategy comparison and session history |
| Memory | Memories, episodes, the profile, stats and config |
| Routing | A visual editor for actions, parameters, execution types and reply templates, with raw YAML |
| Models | The model for each role, and the providers |

### Models

| Role | Default | Env override | Provider |
|---|---|---|---|
| `routing` | `claude-haiku-5-5` | `SOS_LLM_MODEL` | Main (Anthropic by default) |
| `titleGeneration` | inherits routing | `SOS_TITLE_MODEL` | Main |
| `research` | `gpt-4.1-mini` | `SOS_RESEARCH_LLM_MODEL` | OpenAI-compatible |
| `raptorSummarization` | inherits research | `SOS_RAPTOR_MODEL` | OpenAI-compatible |
| `embedding` | `text-embedding-3-small` | `SOS_EMBEDDING_MODEL` | OpenAI-compatible |
| `imageGeneration` | `gpt-image-1` | `SOS_IMAGE_MODEL` | OpenAI-compatible |
| `memory` | `gpt-4.1-mini` | `SOS_MEMORY_MODEL` | OpenAI-compatible |
| `context` | `gpt-4.1-mini` | `SOS_CONTEXT_MODEL` | OpenAI-compatible |

The Models tab can change any role without a restart, and saves the change to `model-config.yaml`; changing the embedding model is the exception. Point the OpenAI-compatible roles at a gateway such as LiteLLM to use other providers. Running them on Claude directly is [#61](https://github.com/SteveVitali/SonOfSteve/issues/61), and a local embedding model is [#62](https://github.com/SteveVitali/SonOfSteve/issues/62).

## Job lifecycle

| Status | Meaning |
|---|---|
| `QUEUED` | Waiting for a worker |
| `BLOCKED` | Waiting for another job on the same PR to finish |
| `PLANNING` | A read-only Claude session is writing a plan |
| `PENDING_CONFIRMATION` | The plan is posted; waiting for you to confirm |
| `RUNNING` | A worker is executing it |
| `FIXING_CI` | Attempting a CI fix |
| `WAITING_FOR_APPROVAL` | A draft PR is open; promote it when you're happy |
| `DONE` | Finished: the PR is ready for review (the summary warns if CI didn't pass), or there was nothing to change |
| `FAILED` | Stopped with an error, shown on the job |
| `CANCELED` | Canceled from chat, the UI or the API |
| `DELETED` | Soft-deleted: hidden, but the document is kept |

The transitions, leases and events are in [ARCHITECTURE](docs/ARCHITECTURE.md#job-lifecycle).

## Repo registry

`repo-registry.yaml` lists the repositories the worker may touch:

```yaml
repos:
  my-api:
    clone: "git@github.com:yourorg/my-api.git"
    default_branch: "main"
    detect:
      keywords: ["my-api", "backend", "api"]   # how a task finds its repo
    commands:                                    # argv arrays, never shell strings
      lint: ["npm", "run", "lint"]
      test_fast: ["npm", "test"]
      test_full: ["npm", "run", "test:full"]
    pr:
      reviewers_default: ["octocat"]
      draft_by_default: true
    ci:
      provider: "github_actions"
    max_worktrees: 2        # concurrent jobs on this repo (default 1)
    clean_mode: "light"     # "light" keeps ignored build caches; "full" cleans everything
```

- **Repo resolution:** a job's repo comes from:
  1. the routing model's `repo_hint`, or the web form,
  2. the PR URL, for PR jobs,
  3. otherwise the `detect.keywords`.
- **`test_level`** picks `test_fast`, `test_full` or neither.
- **`ci.provider`:** `github_actions` is the only one. Without it (or with an unknown name), the worker doesn't watch CI and treats it as passed.
- **`mcp_servers`** gives Claude Code MCP servers, either for one repo or globally ([CONFIGURATION](docs/CONFIGURATION.md)).

The Repos page under the Git tab edits the file.

## Evals

**Routing** ([`src/evals/routing`](src/evals/routing/README.md)): 45 made-up messages and threads, each with the action it should route to. They include ambiguous requests and instructions from people who can't direct the bot. Grading is a plain comparison of the chosen action and its key arguments, with 3 runs per case (2026-12-02):

| Model | Correct | Unexpected side effects | Median latency | Cost per message |
|---|---|---|---|---|
| `claude-sonnet-5-5` | 135/135 | 0 | 1,278 ms | $0.0139 |
| `claude-haiku-5-5` | 135/135 | 0 | 989 ms | $0.0007 |

Haiku met the decision rule set before the run, so it became the default. Both scoring 100% also means the cases need to get harder ([#56](https://github.com/SteveVitali/SonOfSteve/issues/56)).

**Retrieval** ([`src/evals/retrieval`](src/evals/retrieval/README.md)): [SciFact](https://github.com/beir-cellar/beir) (5,183 abstracts), the first 100 test queries (2026-12-02):

| Method | Recall@10 | nDCG@10 | Median latency | LLM cost per query |
|---|---|---|---|---|
| keyword (BM25) | 0.884 | 0.740 | 4 ms | |
| vector | 0.857 | 0.750 | 6 ms | |
| hybrid (RRF) | 0.912 | 0.803 | 11 ms | |
| research `simple` | 0.802 | 0.765 | 9.8 s | $0.0014 |
| research `deep` | 0.865 | 0.771 | 22.5 s | $0.0043 |
| research `agent` | 0.892 | 0.760 | 10.9 s | $0.0045 |

Hybrid search ranks best here, with no LLM. SciFact queries are single claims, so this doesn't settle whether the research strategies help on questions that need several steps ([#60](https://github.com/SteveVitali/SonOfSteve/issues/60)).

`npm run eval:routing -- --run` and `npm run eval:retrieval -- --data <dir> --run` run them (billed). Without `--run`, they print a cost estimate and make no API calls.

## Security

Anyone who can direct the bot can have an agent change code on your machine and push it. What limits that:

- **Who:** only the owner and `SOS_ALLOWED_USERS` can start jobs or use other actions with side effects. Everyone else can only chat.
- **What the agent can do:** Claude Code runs in its Bash sandbox with an allowlisted environment. It can't read your credential directories, and it can write only to its worktree and package caches.
- **What it reads:**
  - Instructions in PR comments count only from collaborators by default.
  - Other people's text in a thread is marked as untrusted, and jobs from such threads wait for you to confirm a plan.
  - Retrieved knowledge, memories and PR text are wrapped as data in every prompt.

What doesn't limit it: your repositories' lint and test commands run outside the sandbox (without credentials), and prompt injection can't be ruled out. Review what it opens.

[SECURITY.md](SECURITY.md) has the trust table, the limits, and what data leaves your machine. In short, code the agent reads goes to Anthropic, chat goes to your routing LLM provider, and with the knowledge layer on, documents, memories and queries go to your OpenAI-compatible provider for embeddings and LLM calls.

## Configuration

Four values are required: `SOS_INTERNAL_API_TOKEN`, `ANTHROPIC_API_KEY`, `SOS_WORKSPACE_ROOT` and `SOS_REPO_REGISTRY`. Everything else is in [CONFIGURATION](docs/CONFIGURATION.md), including [which keys each feature needs](docs/CONFIGURATION.md#which-keys-you-need) and [running workers in a container or VM](docs/CONFIGURATION.md#workers-in-a-container-or-vm).

## Costs

- **Anthropic:** Claude Code's work, and routing each message (about $0.0007 with Haiku). Each job's page shows what its Claude runs cost.
- **Your OpenAI-compatible provider, when the knowledge layer is on:**
  - Embeddings for uploads and for each query.
  - One reranking call per chat message when both knowledge and memory return results, plus a research run when it escalates.
  - About one LLM call per remembered interaction.
  - RAPTOR summaries after uploads.

There is no spending cap yet. `SOS_MAX_RUNTIME_MINUTES`, `SOS_MAX_CI_FIX_ATTEMPTS` and `SOS_JOB_MAX_ATTEMPTS` limit how long and how often a job runs, and the research strategies have per-run budgets.

## Limits

- Claude Code is the only coding agent, and GitHub is the only code host. GitHub Actions is the only CI provider.
- One owner per server. There are no separate accounts.
- Tested on macOS, and in CI on Linux. Windows is untested.
- Known bugs are [open issues](https://github.com/SteveVitali/SonOfSteve/issues?q=is%3Aissue+is%3Aopen+label%3Abug), labelled by area. Each subsystem doc lists its own under "Known limits".

## Roadmap

- Run the research, memory and context calls on Claude ([#61](https://github.com/SteveVitali/SonOfSteve/issues/61)), and a local embedding model ([#62](https://github.com/SteveVitali/SonOfSteve/issues/62)).
- A multi-step retrieval eval ([#60](https://github.com/SteveVitali/SonOfSteve/issues/60)) and harder routing cases ([#56](https://github.com/SteveVitali/SonOfSteve/issues/56)).
- One adapter for Slack and Discord ([#59](https://github.com/SteveVitali/SonOfSteve/issues/59)), and another CI provider ([#58](https://github.com/SteveVitali/SonOfSteve/issues/58)).
- Spending caps, metrics (request counts, durations, error rates) and rate limits on the web API.
- A review view for `WAITING_FOR_APPROVAL` jobs, with the diff and a reject button. Promoting a draft already works.
- Other coding agents beside Claude Code.

[Good first issues](https://github.com/SteveVitali/SonOfSteve/labels/good%20first%20issue) are tagged.

## Troubleshooting

Run `npm run doctor` first.

- **Slack is silent:**
  - Check that Socket Mode is on, that `SLACK_APP_TOKEN` starts with `xapp-`, and that the bot is in the channel.
  - Check that the channel isn't excluded by `SOS_ALLOWED_CHANNELS`.
  - Check the server log.
- **Discord is silent:**
  - Check that the Message Content intent is on and the token is current.
  - Check that the bot can read and send in the channel.
  - The server log says "Discord bot gateway connected" when it's up.
- **MongoDB won't connect:** check `MONGO_URI` and that `docker compose up -d` is running. For Atlas, check its network access list.
- **Jobs stay queued:** check the Workers tab and `$SOS_WORKSPACE_ROOT/logs/worker.log`. The server and worker must share `SOS_OWNER_ID` and `SOS_INTERNAL_API_TOKEN`.
- **A knowledge-layer page says "Not configured":** add the key it names and restart the server.
- **Old worktrees:** they stay for reuse. In the clone under `$SOS_WORKSPACE_ROOT`, use `git worktree list`, `git worktree remove` and `git worktree prune`.

## How this was built

Mostly by coding agents, in February and March 2026, with a security and correctness pass before release. The prompts used to build the memory system are kept in [docs/design](docs/design/README.md). The design documents the agents worked from have become the reference docs above.

## Documentation

[All documentation](docs/README.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Code of Conduct](CODE_OF_CONDUCT.md) · [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE)
