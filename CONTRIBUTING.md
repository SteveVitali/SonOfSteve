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

## Before you open a pull request

```bash
npm run check              # Biome: lint and formatting (check:fix to apply)
npm run typecheck
npm test
npm run build
```

CI runs the same four. A pre-commit hook formats staged files.

- **One change per pull request.** Say what it does and how you tested it, including what you didn't test.
- **Add a test** that fails without your change when you fix a bug.
- **Update the docs** your change makes wrong: [CONFIGURATION](docs/CONFIGURATION.md) for settings, [API](docs/API.md) for endpoints, [ARCHITECTURE](docs/ARCHITECTURE.md) for structure.
- **Commit messages** follow [Conventional Commits](https://www.conventionalcommits.org/): `feat:`, `fix:`, `docs:`, `test:`, `chore:`, with an optional scope such as `fix(worker):`.
- **Agent-written code is fine.** You're responsible for it: read it, run it, and be ready to explain it.

For anything large, open an issue first. Security problems go through [SECURITY.md](SECURITY.md), not issues.

## Conventions

- ES modules only, with `.js` extensions in imports. Named exports.
- Validate API input with Zod (`src/server/jobs/jobModel.ts`).
- Log with `createLogger("area")`, which redacts known token formats. No `console.log` in the server or worker.
- Job documents are read and written through `src/server/jobs/jobRepo.ts`.
- Tests sit next to the code as `*.test.ts`. Mock `claude` and `gh`; use real Git in temporary directories and `mongodb-memory-server` for the database.

## Where things go

| To add | Start with |
|---|---|
| A job field | `JobDoc` in `src/shared/types.ts`, then `jobModel.ts` and `jobService.ts` |
| A job type | `JobType` in `src/shared/types.ts`, a schema in `jobModel.ts`, an executor in `src/worker/executor/` (see `runRespondToComments.ts`), and dispatch in `src/worker/poller.ts` |
| A worker event | `WorkerEventType` in `src/shared/types.ts`, `handleWorkerEvent` in `jobService.ts`, and `slack/formatting.ts` if it notifies |
| A CI provider | Implement `CIProvider` (`src/worker/executor/ci/ciProvider.ts`) and register it in `ci/index.ts` |
| An LLM provider | Implement `LLMProvider` (`src/server/llm/llmProvider.ts`) and register it in `llm/index.ts` |
| An endpoint | `workerRoutes.ts`, `webRoutes.ts`, `chatRoutes.ts` or `kbRoutes.ts`, then the client (`src/worker/apiClient.ts` or `src/ui/src/api.ts`) |
| A routing action | `routing-config.yaml`; see [ARCHITECTURE](docs/ARCHITECTURE.md). Add a case to `src/evals/routing/cases.yaml` |

## Good first contributions

- A CI provider besides GitHub Actions.
- Type errors in the web UI: `npx tsc --noEmit -p src/ui` still reports some.
- Routing eval cases for phrasings that go wrong.
