# Son of Steve

<img src="docs/assets/logo.png" alt="" width="96" align="right">

[![CI](https://github.com/SteveVitali/SonOfSteve/actions/workflows/ci.yml/badge.svg)](https://github.com/SteveVitali/SonOfSteve/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](.nvmrc)

Mention it in Slack or Discord, or use the web UI. It runs Claude Code in a Git worktree on your machine, runs your checks, reviews its own diff, opens a pull request, and fixes CI failures.

> **Status: alpha.** Built for one operator on a machine and network they trust. Read [the security model](#security) before connecting it to a shared channel.

## Quick start

You need [Node.js 22+](https://nodejs.org), Docker (for MongoDB), the [GitHub CLI](https://cli.github.com) signed in with `gh auth login`, [Claude Code](https://code.claude.com), and an Anthropic API key. On Linux, also install `bubblewrap` and `socat` for the agent's sandbox.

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

If port 3000 is taken, set `SOS_SERVER_PORT` in `.env`. To run the server in Docker as well, see [the server in a container](docs/CONFIGURATION.md#the-server-in-a-container). Newer npm versions list packages whose install scripts didn't run; nothing needs approving.

To use it from chat, follow [Slack setup](docs/SLACK_SETUP.md) or [Discord setup](docs/DISCORD_SETUP.md). Either is optional.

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

1. A message or web request comes in. An LLM decides whether it's a task, a question, or something about an existing job.
2. A task is queued. Complex tasks get a plan first, and wait for your confirmation.
3. A worker claims the job with a lease. If the worker dies, the lease expires and another one picks the job up.
4. The worker prepares a worktree and runs Claude Code in it.
5. It runs your lint and test commands, then a second Claude run reviews the diff.
6. It commits, pushes, and opens a pull request: a draft unless you say otherwise.
7. It watches GitHub Actions and makes a limited number of attempts to fix failures.
8. Progress goes to the thread and the web UI.

More in [ARCHITECTURE](docs/ARCHITECTURE.md).

## Features

- **Jobs**: create, plan, confirm, cancel, retry, and promote a draft pull request.
- **Review comments**: point it at a pull request, and it addresses the unresolved threads and replies.
- **Reviews**: ask it to review a pull request and post inline comments, or to review and fix its own.
- **Worktree pool**: several jobs per repository, with build caches kept between them.
- **Web UI**: jobs with timelines and cost, live agent output, workers, chat, and editors for repos, models and routing actions.
- **Routing you can change**: actions and the bot's [persona](docs/PERSONA.md) live in `routing-config.yaml`, and an [eval](src/evals/routing/README.md) checks how well a model routes to them.

**Knowledge layer**, on once you add an OpenAI-compatible key ([which keys](docs/CONFIGURATION.md#which-keys-you-need)): knowledge bases with hybrid vector + BM25 search and RAPTOR indexing, agentic RAG research over them, long-term memory, and context assembly that reranks both into chat replies and, optionally, coding jobs. Also image generation, and a cached view of your GitHub org's activity (needs a GitHub token and org).

```
@SonOfSteve fix the broken date test in my-app
@SonOfSteve plan moving the search index to OpenSearch
@SonOfSteve what's the status of 3fa2b6d4?
@SonOfSteve address the review comments on https://github.com/you/my-app/pull/99
```

## Security

Anyone who can direct the bot can have an agent change code on your machine and push it. What limits that:

- **Who:** only the owner and `SOS_ALLOWED_USERS` can start jobs or use other actions with side effects. Everyone else can only chat.
- **What the agent can do:** Claude Code runs in its Bash sandbox with an allowlisted environment. It can't read your credential directories, and it can write only to its worktree and package caches.
- **What it reads:** instructions in PR comments count only from collaborators by default. Other people's text in a thread is marked as untrusted, and jobs from such threads wait for you to confirm a plan.

What doesn't: your repositories' lint and test commands run outside the sandbox (without credentials), and prompt injection can't be ruled out. Review what it opens. [SECURITY.md](SECURITY.md) has the trust table, the limits, and what data leaves your machine. In short, code the agent reads goes to Anthropic, and chat goes to your LLM provider.

## Configuration

Four values are required: `SOS_INTERNAL_API_TOKEN`, `ANTHROPIC_API_KEY`, `SOS_WORKSPACE_ROOT` and `SOS_REPO_REGISTRY`. Everything else is in [CONFIGURATION](docs/CONFIGURATION.md), including [running workers in a container or VM](docs/CONFIGURATION.md#workers-in-a-container-or-vm).

## Costs

You pay Anthropic for Claude Code's work and for routing messages. Each job's page shows what its Claude runs cost. There is no spending cap yet; `SOS_MAX_RUNTIME_MINUTES`, `SOS_MAX_CI_FIX_ATTEMPTS` and `SOS_JOB_MAX_ATTEMPTS` limit how long and how often a job runs.

## Limits

- Claude Code is the only coding agent, and GitHub is the only code host. GitHub Actions is the only CI provider.
- One owner per server. There are no separate accounts.
- Tested on macOS, and in CI on Linux. Windows is untested.

## How this was built

Mostly by coding agents, in February and March 2026, with a security and correctness pass before release. The [design documents](docs/design/README.md) the agents worked from are included, along with the prompts used to build the memory system.

## Documentation

[All documentation](docs/README.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md)

## Troubleshooting

Run `npm run doctor` first.

- **Slack is silent:** check that Socket Mode is on, `SLACK_APP_TOKEN` starts with `xapp-`, and the bot is in the channel.
- **Discord is silent:** check that the Message Content intent is on and the bot can read the channel.
- **Jobs stay queued:** check the Workers tab, `$SOS_WORKSPACE_ROOT/logs/worker.log`, and that server and worker share `SOS_OWNER_ID` and `SOS_INTERNAL_API_TOKEN`.
- **Old worktrees:** they stay for reuse. In `$SOS_WORKSPACE_ROOT`, use `git worktree list` and `git worktree remove` in the clone.

## License

[MIT](LICENSE)
