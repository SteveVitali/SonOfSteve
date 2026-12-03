# Contributing

Issues and pull requests are welcome, from people and from coding agents. Agents should also read [AGENTS.md](AGENTS.md).

## Setup

Node.js 22 or newer, and Docker for MongoDB.

```bash
npm ci
docker compose up -d       # MongoDB on 127.0.0.1:27017
cp .env.example .env       # fill in the four required values
npm run doctor             # checks the setup
npm run dev                # server, one worker, and the UI with hot reload (:5173)
```

Tests don't need any of this: they start their own in-memory MongoDB and never call an LLM.

| Command | What it runs |
|---|---|
| `npm run dev` | Server, one worker and the Vite UI together (`concurrently`). The server's own worker pool is off (`SOS_WORKER_PROCESSES=0`) so the separate worker is the only one |
| `npm run server` | The server (`tsx`), serving the API and, once built, the UI on :3000. It also spawns `SOS_WORKER_PROCESSES` workers (default 1); set that to `0` if you run `npm run worker` in another terminal, since workers on one machine can collide ([#146](https://github.com/SteveVitali/SonOfSteve/issues/146)) |
| `npm run worker` | One worker alone. It claims real jobs, so point it at a test registry |
| `npm run dev:ui` | Vite on :5173 with hot reload, proxying `/api` to the server on :3000 |
| `npm run doctor` | Setup checks: Node, the required env, MongoDB, the Anthropic key, `claude` and `gh`, the sandbox, the workspace and registry, and which optional features are on |
| `npm run test:watch` | Vitest in watch mode |
| `npm run test:coverage` | Vitest with V8 coverage, written to `coverage/` |
| `npm run eval:routing`, `npm run eval:retrieval` | The evals in [`src/evals/`](src/evals/). Without `--run` they only print the plan and the cost estimate; with it they make billed API calls |

## Before you open a pull request

```bash
npm run check              # Biome: lint, formatting and the warning budget (check:fix to apply)
npm run typecheck
npm test
npm run build
```

CI runs the same four, plus `npm audit --omit=dev --audit-level=high`. A pre-commit hook (Husky and lint-staged) runs `biome check --write` on staged files. `npm run check` also fails if the Biome warning count rises above `.biome-warning-budget`; lower the budget when you remove warnings.

- **One change per pull request.** Say what it does and how you tested it, including what you didn't test.
- **Add a test** that fails without your change when you fix a bug.
- **Update the docs** your change makes wrong: [CONFIGURATION](docs/CONFIGURATION.md) for settings, [API](docs/API.md) for endpoints, [ARCHITECTURE](docs/ARCHITECTURE.md) for structure.
- **Commit messages** follow [Conventional Commits](https://www.conventionalcommits.org/): `feat:`, `fix:`, `docs:`, `test:`, `chore:`, with an optional scope such as `fix(worker):`.
- **Agent-written code is fine.** You're responsible for it: read it, run it, and be ready to explain it.

For anything large, open an issue first. Issues use the bug report and feature request forms, and pull requests start from a template with a testing checklist. Security problems go through [SECURITY.md](SECURITY.md), not issues.

## Conventions

- ES modules only, with `.js` extensions in imports. Named exports, no default exports. TypeScript `strict` is on.
- Names: files `camelCase.ts`, types and interfaces `PascalCase`, functions `camelCase`, constants `UPPER_SNAKE_CASE` (`TERMINAL_STATUSES`, `SLACK_NOTIFY_EVENTS`). The app's env vars start with `SOS_`; third-party names (`SLACK_*`, `MONGO_URI`, `GH_TOKEN`, `OPENAI_API_KEY`) keep theirs, and so does `WEB_BASIC_AUTH_*`.
- Validate API input with Zod (`src/server/jobs/jobModel.ts`).
- Log with `createLogger("area")`. It redacts known token formats (Slack, GitHub, Anthropic, OpenAI-style and AWS keys, bearer tokens, private keys) and passwords in URLs, but not the values of secret env vars, so don't log those (`src/shared/redact.ts`). No `console.log` in the server or worker.
- Job documents are read and written through `src/server/jobs/jobRepo.ts`. Conversations, knowledge bases, memory and GitHub data have their own repositories.
- Process boundary: the worker never imports `src/server/`. The server imports one thing from `src/worker/`: `promotePr` (`worker/executor/pr.ts`), which marks a draft PR ready from the UI (`webRoutes.ts`) or chat (`routing/executors/jobs.ts`).
- Tests sit next to the code as `*.test.ts`. Mock `claude` and `gh`; use real Git in temporary directories and `mongodb-memory-server` for the database. Changes to `jobRepo.atomicClaim` need tests that race claims against each other (see `jobRepo.test.ts`).
- The rules in [AGENTS.md](AGENTS.md#rules-that-keep-this-safe) apply to people too: no shell strings, an allowlisted agent environment, owner-only side effects from chat, untrusted text wrapped before it reaches a prompt.

## Where things go

| To add | Steps |
|---|---|
| A job field | 1. `JobDoc` in `src/shared/types.ts`. 2. The Zod schema in `jobModel.ts`. 3. Set it in `createJobFromSlack`, `createJobFromDiscord` and `createJobFromWeb` (`jobService.ts`), and copy it in `retry` if a retried job should keep it. 4. Show it in `src/ui/src/components/jobs/JobDetail.tsx`. 5. If chat should set it, add a parameter to the `create_job` and `plan_job` actions in `routing-config.default.yaml`, and pass it on in `executeCreateJob` (`routing/executors/jobs.ts`), which forwards only the arguments it names. The routing model fills it in |
| A job type | 1. `JobType` in `src/shared/types.ts`. 2. A schema in `jobModel.ts` and a service function in `jobService.ts`. 3. An executor in `src/worker/executor/` (see `runRespondToComments.ts`). 4. Dispatch in `src/worker/poller.ts`. 5. A web route, and a routing action if chat should start it (`routing/executors/jobs.ts`). 6. The UI client in `src/ui/src/api/jobs.ts` |
| A worker event | 1. `WorkerEventType` in `src/shared/types.ts`. 2. Emit it from the executor (`events.emit` in `runJob.ts`). 3. Handle it in `handleWorkerEvent` (`jobService.ts`). 4. To notify chat, add it to `SLACK_NOTIFY_EVENTS` and format it in `slack/formatting.ts`; Slack and Discord share it through `NotificationPoster`. Web chat conversations get only `PR_CREATED` and `CI_FAILED` (`handleWorkerEvent`), worded in `chat/conversationNotifier.ts` |
| A routing action | Add it to `routing-config.default.yaml` with a description, parameters and an existing execution type, or add it under `custom_actions` in your own `routing-config.yaml` (no code). Add cases to `src/evals/routing/cases.yaml`. Actions other than plain replies are owner-only unless you set `owner_only: false` (`isOwnerOnlyAction`) |
| An execution type | 1. A type in the `ExecutionDef` union (`routing/routingTypes.ts`). 2. An executor in `src/server/routing/executors/`. 3. A case in `executeAction` (`routing/executors.ts`). 4. The editor in `src/ui/src/components/routing/` |
| A research strategy | 1. `ResearchStrategy` in `src/shared/researchTypes.ts`. 2. A profile in `STRATEGY_PROFILES` (`kb/research/strategies.ts`). 3. Any new stages in `kb/research/stages/`. 4. The `strategy` enum of the `kb_search` action in `routing-config.default.yaml`, and `VALID_STRATEGIES` in `routing/researchExecutor.ts`; chat replaces a name missing from that list with `default_strategy`. 5. The other lists of strategy names: `validStrategies` in `routing/routingConfig.ts`, the unions in `routing/routingTypes.ts`, and the web UI's `ResearchStrategy` type and pickers (`src/ui/src/api/research.ts`, `components/kb/`). The research API checks names against `STRATEGY_PROFILES` and falls back to `simple`. See [RESEARCH_PIPELINE](docs/RESEARCH_PIPELINE.md) |
| A model role | `ModelRoleName`, `VALID_ROLES`, a default and a `resolveRole` call with its env var in `src/shared/modelConfig.ts`; read it with `getModelForRole`. Document the env var in [CONFIGURATION](docs/CONFIGURATION.md) |
| A setting | Read it in `src/server/config.ts` (or the area's config module), add it to `.env.example` if most setups need it, and document it in [CONFIGURATION](docs/CONFIGURATION.md). Never pass a secret to `buildAgentEnv` or `buildCheckEnv`. Values of env vars named like `TOKEN`, `SECRET` or `API_KEY` are redacted from PR text, GitHub comments and worker reports (`redactSecrets` in `src/shared/redact.ts`), not from logs |
| A CI provider | 1. Implement `CIProvider` (`src/worker/executor/ci/ciProvider.ts`) in a new file such as `ci/circleci.ts`. 2. Register it in `createCIProvider` (`ci/index.ts`). 3. Accept it as `ci.provider` in `repo-registry.example.yaml`, and add it to the CI Provider select in `src/ui/src/components/registry/RepoCard.tsx` |
| An LLM provider | 1. Implement `LLMProvider` (`src/server/llm/llmProvider.ts`) in a new file. 2. Register it in `createLLMProvider` (`llm/index.ts`), and add its name to `LLMProviderType` and `VALID_PROVIDERS` (`src/shared/modelConfig.ts`), `resolveLlmProvider` (`src/server/config.ts`, which exits on an unknown `SOS_LLM_PROVIDER`) and the Models page's `PROVIDER_OPTIONS`. 3. Document its env vars in [CONFIGURATION](docs/CONFIGURATION.md), and add a setup option beside Options A and B in [SLACK_SETUP](docs/SLACK_SETUP.md) |
| An endpoint | 1. The route file for its area: `api/webRoutes.ts`, `api/workerRoutes.ts`, `api/githubRoutes.ts`, `chat/chatRoutes.ts`, `kb/kbRoutes.ts`, `memory/memoryRoutes.ts` or `context/contextRoutes.ts`. 2. A Zod schema for its input. 3. The client: `src/worker/apiClient.ts`, or the area's file in `src/ui/src/api/`. 4. A UI component under `src/ui/src/components/`, routed in `App.tsx`. 5. [API](docs/API.md) |

## Manual checks

Tests cover the queue and pipelines with mocks. Before a change to the job lifecycle, chat or the worker, also try it for real with a test repo in the registry:

1. Create a job in the web UI. It appears in the list as `QUEUED`.
2. Mention the bot in Slack or Discord with a coding task. It replies "Queued" with the task ID in the thread.
3. Start a worker. It claims the job, which moves to `RUNNING`, then `WAITING_FOR_APPROVAL` when it opens a draft PR (the default), or `DONE` or `FAILED`, with events in the timeline.
4. Kill the worker mid-job. After the lease expires (`SOS_LEASE_SECONDS`) another worker reclaims it, up to `SOS_JOB_MAX_ATTEMPTS`.
5. Cancel a running job. It becomes `CANCELED`, and the worker stops at its next checkpoint.
6. Retry a failed job. A new job is created with `parent_task_id` pointing at the original.
7. Delete a job. It becomes `DELETED` and disappears from the list.
8. Redeliver a Slack event (or send the same event ID twice). Only one job is created.

## Good first contributions

Issues labelled [good first issue](https://github.com/SteveVitali/SonOfSteve/labels/good%20first%20issue), and:

- A CI provider besides GitHub Actions.
- Routing eval cases for phrasings that go wrong.

Everyone taking part is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
