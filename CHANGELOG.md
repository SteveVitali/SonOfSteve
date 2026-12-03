# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## 0.1.0 (2026-12-03): the first public release

- Jobs from Slack, Discord and a web UI, with LLM routing, plans you confirm before work starts, and a MongoDB queue with leases.
- Workers that run Claude Code in pooled Git worktrees, run local checks, review their own diff, open pull requests, fix CI failures, and answer review comments.
- The agent runs in a sandbox with an allowlisted environment. Chat actions with side effects are owner-only.
- Runs on one Anthropic key. `npm run doctor` checks the setup, and workers can run in a container.
- A knowledge layer, on with an OpenAI-compatible key: knowledge bases with hybrid search, research over them, long-term memory, and context assembly. Also image generation, and a GitHub activity view (with a GitHub token and org).

Changes from before the first release are in [docs/design/PRE_RELEASE_CHANGES.md](docs/design/PRE_RELEASE_CHANGES.md).
