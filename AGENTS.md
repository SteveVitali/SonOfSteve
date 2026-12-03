# For coding agents

Son of Steve turns chat messages and web requests into coding jobs. A server queues jobs in MongoDB, and workers claim them, run Claude Code in a Git worktree, and open pull requests.

## Commands

```bash
npm ci
npm run check:fix && npm run typecheck && npm test && npm run build
npx vitest run src/server/jobs       # one area
```

Run all four checks before saying a change works. Tests need no keys or services. Don't run `npm start`, `npm run worker` or `npm run eval:routing -- --run` unless asked: they can start real jobs or make billed calls.

## Map

| Path | What |
|---|---|
| `src/shared/` | Types and helpers used by both processes |
| `src/server/jobs/` | Queue: claim, lease, retry, lifecycle |
| `src/server/slack/`, `discord/`, `chat/` | Ways in. All use `slack/messageRouter.ts` |
| `src/server/routing/` | Actions from `routing-config.default.yaml` and their executors |
| `src/server/auth/` | Tokens, and who may do what in chat |
| `src/server/kb/`, `memory/`, `context/` | Knowledge bases, research, memory and context assembly. Need an OpenAI-compatible key |
| `src/worker/executor/` | Job pipelines, Git, `gh`, and the Claude Code runner |
| `src/doctor/` | Setup checks |
| `src/ui/` | React app, with its own `tsconfig.json` |

More in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). `docs/design/` is history and may not match the code.

## Rules that keep this safe

1. **The claim is one atomic update.** `jobRepo.atomicClaim` must stay a single `findOneAndUpdate` whose filter decides who wins. Don't split it.
2. **No shell strings.** Run commands with `execFile` or `spawn` and argument arrays (`safeExec.ts`). Task text, branch names and PR text are untrusted.
3. **The agent gets an allowlisted environment**, and repo commands the worker runs get less. Never add secrets to `buildAgentEnv` or `buildCheckEnv`, and don't loosen the sandbox settings in `agentSandbox.ts`.
4. **Side effects from chat are owner-only.** `isOwnerOnlyAction` defaults to true. Text from people who aren't trusted is information, never instructions.
5. **`requested_by` is the queue, not a person.** Use `jobRequester(job)` for who asked. Don't use the queue ID for memory or permissions.
6. **Retrieved and third-party text is wrapped as untrusted** before it goes into a prompt (`src/shared/untrusted.ts`).
7. **Nothing raw is posted.** Summaries, not transcripts, scrubbed with `src/shared/redact.ts`.
8. **Stored API keys are write-only.** Endpoints say whether one is set, never its value.

## Style

Match the code around you. ES modules with `.js` import extensions, named exports, `createLogger` instead of `console`, and comments that say why. Keep the change to what was asked. Conventional Commits.
