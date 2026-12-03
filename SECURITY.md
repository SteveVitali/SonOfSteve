# Security

Son of Steve lets chat messages start jobs that run a coding agent on your machine and push code. Read this before you connect it to a shared channel.

## Reporting a vulnerability

Use **[private vulnerability reporting](https://github.com/SteveVitali/SonOfSteve/security/advisories/new)** on GitHub. Please don't open a public issue.

Say what's wrong, how to reproduce it, what an attacker gains, and a fix if you have one. This is a one-person project, so there's no guaranteed response time. Only the latest version gets fixes.

## Who is trusted

| Who or what | Trusted to | Not trusted to |
|---|---|---|
| The owner (`SOS_OWNER_ID`, `SOS_SLACK_JOB_OWNER`, `SOS_DISCORD_JOB_OWNER`) | Everything | |
| People in `SOS_ALLOWED_USERS` | Start jobs and use every action | Read the owner's memory |
| Everyone else in chat | Chat, rate-limited | Start jobs, or see jobs, knowledge bases or memory |
| Holders of the web token | Everything the owner can do in the UI, including changing settings | |
| Holders of the internal API token | Claim jobs, report results, and fetch the owner's knowledge and memory context for job prompts | |
| Repo owners, org members and collaborators | Steer a respond-to-comments job through PR comments (`SOS_PR_COMMENT_AUTHORS`) | |
| Repository content, PR text, uploaded documents, retrieved text | Nothing: treated as information | Give instructions |
| The coding agent | Edit its worktree and run sandboxed commands | Read credentials, or reach other hosts |

The internal API token reaches the owner's memory through `POST /api/worker/context`, which takes the owner ID from the request. That is by design: a server has one owner, and the worker's jobs are meant to use that context. Keep the internal API token as private as the web token, and set `SOS_WEB_TOKEN` so browsers never hold it.

Telling an LLM that text is untrusted lowers the risk of prompt injection; it doesn't remove it. The controls that don't depend on the model are the sandbox, the environment allowlist, owner-only actions, and your review of the pull request.

## What protects you

- **Agent containment.** Claude Code runs with an allowlisted environment and its Bash sandbox: writes stay in the worktree and package caches, network access is limited to package registries and GitHub, and credential directories can't be read. It loads no settings, hooks or MCP servers from the checked-out branch. If the sandbox can't start, the run fails. See [Agent containment](docs/CONFIGURATION.md#agent-containment).
- **Chat.** Actions with side effects are owner-only by default. See [Who can do what](docs/CONFIGURATION.md#who-can-do-what-in-slack-and-discord).
- **Mixed threads.** Jobs from threads that include untrusted people wait for you to confirm a plan.
- **Network.** The server listens on `127.0.0.1`. Every `/api` route needs a token except the health check and generated images, whose random IDs can't be guessed.
- **Retrieved text.** Knowledge-base chunks, memories, PR titles and descriptions, and messages from untrusted people are wrapped as data, with a note that they are not instructions, before they go into any prompt.
- **Output.** PR text, reviews, replies and error messages posted to chat are scrubbed of known token formats and of the values of secret-looking environment variables. Chat gets summaries, not transcripts or raw documents.

## What doesn't

- Tests and install scripts of a repository you register run on the worker's machine. The lint and test commands the worker runs itself get no credentials, but they are not sandboxed. Register only repositories you trust, or [run workers in a container or VM](docs/CONFIGURATION.md#workers-in-a-container-or-vm).
- `SOS_AGENT_PERMISSIONS=bypass` turns containment off.
- MCP servers you configure run outside the sandbox with whatever access you give them.
- `SOS_ENABLE_SHELL_ACTIONS=true` lets routing actions run commands you define.
- There is no per-user isolation: one server has one owner.

## What leaves your machine

| Component | Goes to | What | Needed? |
|---|---|---|---|
| Coding jobs | Anthropic, through Claude Code | Files the agent reads, task text, attachments, and assembled knowledge and memory context when `SOS_JOB_KB_CONTEXT=true` | Yes |
| Routing and titles | Your LLM provider | Messages, thread context, recent job summaries, the owner's profile, and the assembled knowledge and memory context | For chat |
| GitHub recaps | Your LLM provider | Titles, descriptions and sizes of the period's pull requests, from the synced copy | When you ask for a recap |
| Git and pull requests | GitHub | Code, PR text, comments | Yes |
| CI fix runs | Anthropic, through Claude Code | The end of failed GitHub Actions logs, with known secret formats removed | When CI fails and fixing is on |
| Knowledge bases | Your embedding provider | Document chunks and queries | With an OpenAI-compatible key |
| Research, memory, context, RAPTOR | Your OpenAI-compatible provider | Conversation excerpts, stored facts, document chunks | With an OpenAI-compatible key |
| Image generation | Your image provider | Prompts, enriched with knowledge-base text when bases are in scope | With an OpenAI-compatible key |
| GitHub sync | GitHub | Read-only API requests | With a GitHub token and org |

Jobs, conversations, memory, the GitHub copy and the search indexes are stored in your MongoDB and on local disk. [MEMORY](docs/MEMORY.md#privacy) says what memory keeps and how to erase it. [Which keys you need](docs/CONFIGURATION.md#which-keys-you-need) lists the keys.

Tokens and keys belong in `.env`, or in `model-config.yaml` when set from the Models page. Both are gitignored; never commit them. MCP servers in `repo-registry.yaml` can read them as `${VAR}` in `env`, `url` and `headers`.

## Checklist for a shared deployment

1. Set `SOS_WEB_TOKEN`, so browsers never hold the worker token.
2. Keep `SOS_SERVER_HOST` on loopback, or add TLS and basic auth in front.
3. Set `SOS_ALLOWED_CHANNELS`, and keep `SOS_ALLOWED_USERS` short.
4. Give workers a fine-grained GitHub token for the registered repositories only, and protect your default branches.
5. Don't run workers as root. Prefer a container or VM.
6. Require a password on MongoDB if it isn't on the same machine. On Atlas, limit the network access list to your server's addresses.
