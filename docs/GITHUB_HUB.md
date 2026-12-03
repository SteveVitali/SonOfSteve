# GitHub Hub

The GitHub Hub keeps a MongoDB copy of one GitHub organization: its teams and members, its pull requests with review and comment detail, and daily contribution counts per person. A background sync engine in the server fills and refreshes the copy through the GitHub REST API. Everything that shows GitHub data reads only from MongoDB: the web UI's **Git** tab, the `/api/web/github/*` endpoints, PR comment stats on the Jobs page, and the `github` chat action. Apart from token checks (`GET /user` on each load of Git → Settings, and once per token for the "me" fallback), nothing on a page load or a chat question calls GitHub.

**What it needs.** A GitHub token in `SOS_GITHUB_TOKEN` and an org, set with `SOS_GITHUB_ORG` or in Git → Settings. Without both, sync stays off and every view is empty. The Settings page asks for a classic personal access token with the `repo` and `read:org` scopes, authorized for SSO if the org uses it. Recaps from chat also need the routing LLM (the main provider, `SOS_LLM_API_KEY` or `ANTHROPIC_API_KEY`). No embeddings or OpenAI-compatible key is involved.

This is separate from how workers open pull requests: workers use the `gh` CLI and its own login (see [ARCHITECTURE.md](ARCHITECTURE.md)).

## Contents

- [Architecture](#architecture)
- [Configuration](#configuration)
- [Sync engine](#sync-engine)
- [Data model](#data-model)
- [Analytics and contribution metrics](#analytics-and-contribution-metrics)
- [REST API](#rest-api)
- [Web UI](#web-ui)
- [GitHub questions from chat](#github-questions-from-chat)
- [Failure modes](#failure-modes)
- [Known limits](#known-limits)
- [Not built](#not-built)

## Architecture

```
GitHub REST API + REST Search API
        │  Octokit with the throttling plugin; REST budget + Search token bucket
        ▼
GitHubSyncService  (one loop, one task at a time)
  hot-prs ─────── open and recently updated PRs, then PR detail
  org-sync ────── teams, team members, org members
  backfill-chunk  one 28-day window of PR history per run
  contributions ─ daily per-person counts, from github_prs only
        │  upsert
        ▼
MongoDB: github_prs, github_org_members, github_teams, github_contributions,
         github_sync_chunks, github_sync_state, github_sync_log, github_settings
        │  read only
        ├──► /api/web/github/*  ──►  Git tab (Pull Requests, Contributions, Sync, Settings)
        ├──► POST /api/web/prs/stats  ──►  comment stats on job rows
        └──► github chat action: instant queries, and recaps through the routing LLM
```

The engine uses only the REST API and the REST Search API, never GraphQL. Search is the tight limit: 30 requests a minute, and at most 1,000 results per query. That is why history is fetched in fixed date windows and why capped searches are split by date.

| Module | Role |
|---|---|
| [`syncService.ts`](../src/server/githubSync/syncService.ts) | Start, stop, `reconcile()`, the task loop, backfill scheduling |
| [`prSyncer.ts`](../src/server/githubSync/prSyncer.ts) | Hot sync, the open-PR sweep, backfill chunks, PR detail and comment stats |
| [`orgSyncer.ts`](../src/server/githubSync/orgSyncer.ts) | Teams, team members (with parent teams), org members |
| [`contributionSyncer.ts`](../src/server/githubSync/contributionSyncer.ts) | Daily contribution counts from `github_prs` |
| [`chunks.ts`](../src/server/githubSync/chunks.ts) | Epoch-anchored chunk math |
| [`rateLimitBudget.ts`](../src/server/githubSync/rateLimitBudget.ts), [`octokitClient.ts`](../src/server/githubSync/octokitClient.ts) | REST budget, Search token bucket, the shared Octokit client |
| [`githubConfig.ts`](../src/server/githubSync/githubConfig.ts) | Settings → env → default resolution, token-owner login |
| [`githubRepo.ts`](../src/server/githubSync/githubRepo.ts) | Collections, indexes, upserts, chunk queries, sync state |
| [`syncEventLog.ts`](../src/server/githubSync/syncEventLog.ts) | Sync log writes and the in-process event stream |
| [`githubRoutes.ts`](../src/server/api/githubRoutes.ts) | `/api/web/github/*` |
| [`mongoQueries.ts`](../src/server/github/mongoQueries.ts), [`mongoFormatting.ts`](../src/server/github/mongoFormatting.ts), [`recapService.ts`](../src/server/github/recapService.ts) | Chat queries, their replies, recaps |
| [`executors/github.ts`](../src/server/routing/executors/github.ts) | The `github_query` executor |
| [`components/github/`](../src/ui/src/components/github/) | The Git tab |

## Configuration

Each value resolves in this order: the saved Settings document (`github_settings`, `_id: "global"`), then the environment variable, then the default ([`githubConfig.ts`](../src/server/githubSync/githubConfig.ts)). The sync engine, the web API and chat all use the same resolution. An empty Settings field falls through to the environment; `sync_enabled` is the exception, since a saved `false` wins. Resolved settings are cached for 30 s, and saving Settings clears the cache.

| What | Env var | Settings field | Default | When a change applies |
|---|---|---|---|---|
| Token | `SOS_GITHUB_TOKEN` | none | none: sync off | Restart (the Octokit client is built once, from the first token) |
| Org | `SOS_GITHUB_ORG` | `org` | none: sync off | Saving starts sync if it wasn't running; a running engine switches at its next task |
| Team | `SOS_GITHUB_TEAM_SLUG` | `team_slug` | none | Next request |
| Username | `SOS_GITHUB_USERNAME` | `username` | none; the web API's "me" falls back to the token owner | Next request |
| History to backfill | `SOS_GITHUB_HISTORY_DAYS` | `history_days` | 365 days | Restart or an org change (chunks are planned then) |
| Background sync | `SOS_GITHUB_SYNC_ENABLED` (anything but `false` is on) | `sync_enabled` | on, but only once an org is set | Next task; switching on also starts a stopped engine |
| Default scope | none | `default_scope` | `me` | Next request |
| Default contributions range | none | `contribution_range` | `30d` | Next request |
| Chunk size | `SOS_GITHUB_CHUNK_DAYS` | none | 28 days | Restart; existing chunks of another size are dropped and replanned |
| Chunk epoch | `SOS_GITHUB_CHUNK_EPOCH` | none | `2024-01-01` (UTC midnight) | Restart |
| Hot sync interval | `SOS_GITHUB_SYNC_HOT_INTERVAL` | none | 900 s | Restart |
| Org sync interval | `SOS_GITHUB_SYNC_WARM_INTERVAL` | none | 3,600 s | Restart |

`POST /api/web/github/settings` stores only the seven Settings fields above. `SOS_GH_BOT_LOGINS` and the `pinned_repos` setting no longer exist.

### Scopes

The PR and contributions endpoints take a scope (`scopeAuthorFilter` in [`githubRoutes.ts`](../src/server/api/githubRoutes.ts)):

| Scope | Filter | When it can't be applied |
|---|---|---|
| `me` | `author` (or contribution `login`) is the resolved username. With no username from Settings or the environment, the login of the token's owner is used: one `GET /user` call, cached per token; a failed lookup isn't cached. | No username and no token login: no results, `needs: "username"` |
| `team` | Authors in the team's synced members. Members of child teams count, because org sync tags each member with every ancestor team. | No team: no results, `needs: "team"`. A team with no synced members matches nothing. |
| `org` | No author filter | - |

An explicit `author` (PRs) or `login` (contributions) replaces the scope filter. Requests without a scope use `default_scope`, and the response says which scope it applied. The UI shows "Set it in Git → Settings" when a response has `needs`.

Chat doesn't use the token-owner fallback: "my" questions need a saved username or `SOS_GITHUB_USERNAME` (see [GitHub questions from chat](#github-questions-from-chat)).

## Sync engine

`GitHubSyncService` ([`syncService.ts`](../src/server/githubSync/syncService.ts)) is a process singleton. It runs one task at a time on a timer loop, writes everything to MongoDB, and logs each step to `github_sync_log`.

### Start, reconcile and stop

At boot the server creates the indexes (`ensureGitHubIndexes`) and calls `start()` ([`index.ts`](../src/server/index.ts)). A failure there is logged as a warning and the server runs on without sync. `start()` checks three gates in order and writes a `hot_sync` log line for the first that fails:

1. No token: "GitHub sync disabled: SOS_GITHUB_TOKEN not configured" (warn).
2. No org: "GitHub sync disabled: no org configured …" (info).
3. Sync switched off: "GitHub sync disabled via config" (info).

Otherwise it marks the service running and prepares the org (`prepareOrg`):

1. Restore the hot-sync cursor (`github_sync_state.last_hot_sync_at`) and each task's last run time (`github_sync_state.task_last_run.<task>`).
2. Create the three timed tasks. A task with no recorded run, or whose interval has passed since its last run, is due now; otherwise it waits out the rest of its interval (`computeNextRunAt`). So a restart doesn't rerun everything.
3. Reset chunks stuck `in_progress` with a `started_at` older than 5 minutes (or none) to `pending`.
4. Plan the backfill chunks and queue the backfill task if any chunk is incomplete (see [Historical backfill](#historical-backfill)).

If preparing fails, the service is marked not running and the error is rethrown, so a later attempt can try again. Concurrent `start()` calls share one start and one loop.

**`reconcile()`** runs after every `POST /api/web/github/settings`. If the service isn't running and the resolved config has a token and sync enabled (which requires an org), it calls `start()`. This covers an org set in the UI after a boot without one, and sync switched back on after a boot with it off.

**Idling while sync is off.** Each task run re-reads the config. If sync is switched off, or no org is configured any more, the task returns without work and is rescheduled at its usual interval, so switching sync back on resumes the existing schedule. While idle, `GET /sync-status` reports `running: false` (`running` is "started, and sync is on"), and `POST /sync/trigger` answers 409.

**Org change.** If the resolved org differs from the one the tasks were set up for, the next task logs "Org changed to X: starting over" and runs `prepareOrg` for the new org instead of its own work. Data already stored for the old org stays in MongoDB.

**Stop.** `stop()` clears the timer; the shutdown handler calls it on `SIGINT` and `SIGTERM`. A task already running finishes its current await chain but schedules nothing after it.

### The task loop

The loop keeps a list of tasks, each with a priority, an interval and a next run time. When woken, it runs the due task with the lowest priority number; among equal priorities, the first in the list wins, and `org-sync` is listed before `backfill-chunk`. With nothing due it sleeps until the soonest task, at most 10 s. After a task finishes, or throws (logged as "Sync task failed"), it is rescheduled one interval from then and the loop continues.

| Task | Priority | Interval | Work |
|---|---|---|---|
| `hot-prs` | 1 | `SOS_GITHUB_SYNC_HOT_INTERVAL`, 900 s | [Hot sync](#hot-sync) and PR detail refresh |
| `org-sync` | 2 | `SOS_GITHUB_SYNC_WARM_INTERVAL`, 3,600 s | [Org sync](#org-sync) |
| `backfill-chunk` | 2 | 5 s; first run 10 s after start | One [backfill chunk](#historical-backfill) per run, while chunks remain |
| `contributions` | 3 | 3,600 s, fixed | [Contribution rebuild](#contribution-rebuild) |

A run's start time is recorded as the task's `lastRunAt` and persisted to `github_sync_state.task_last_run.<task>` after it succeeds. On a first boot all three timed tasks are due at once, so the hot sync (with up to 200 PR detail fetches) runs first, then org sync, then the backfill begins.

`POST /api/web/github/sync/trigger` sets a task's next run to now. For `backfill` it first resets every `failed` or `in_progress` chunk of the org to `pending` with `attempt: 0`, then queues the backfill task, or brings it forward if it is already queued.

### Hot sync

`syncOpenPrs` ([`prSyncer.ts`](../src/server/githubSync/prSyncer.ts)) keeps open and recently changed PRs current. It has two modes.

**Incremental**, when there is a cursor: one search for `org:<org> type:pr updated:>=<cursor>`, with no state filter, so new PRs, edits, merges and closes all appear. The cursor is the **start time** of the previous successful hot sync, stored as `github_sync_state.last_hot_sync_at`. A run can take minutes (it fetches PR detail), and stamping the end time would skip PRs updated while it ran. A failed run doesn't move the cursor, so the next run covers the same window again.

**Full open-PR sweep**, on the first run for an org (no cursor), or when the incremental search would return more than 1,000 results. It searches `org:<org> type:pr is:open`. If that is over the cap too, it searches by `updated` date windows instead (`searchOpenPrsSubdivided`):

1. Five starting windows: the last 30 days (`updated:>=`), 30–90 days, 90–365 days, 365–730 days, and older than 730 days (`updated:<=`).
2. A window still over the cap is split in two and both halves are searched, older half first. A bounded window splits at its midpoint; an open-ended one 365 days from its known edge.
3. Splitting stops at a window of 1 day or less, or at depth 10. A window still over the cap then logs an error, "CANNOT SUBDIVIDE … remainder lost", and keeps the first 100 results.

Results are merged by PR id.

**Stored open PRs missing from a sweep.** A sweep returns only PRs open now. After it replaces a capped incremental search, PRs merged or closed during the gap would otherwise stay `open` in MongoDB, because no later search returns them unless they change again. So after every full sweep, stored PRs with `state: "open"` that the sweep didn't return lose their `detail_synced_at`. That puts them in the detail-refresh queue below, whose `pulls.get` call records their real state. The sync log says how many were queued. PRs that were both opened and closed during such a gap are in neither search, so the hot sync never sees them.

Search results are upserted, then the run refreshes PR detail.

### PR detail refresh

The search API doesn't return size, branches, reviewers, reviews, comments or the description, so each PR needs per-PR calls (`enrichPrDetails`). At the end of every hot sync, the engine selects up to **200** stored PRs of the org that need it, open first (`state` descending, then `updated_at` descending). A PR needs a refresh when (`DETAIL_REFRESH_FILTER` and `needsDetailRefresh`):

- it has never been fetched (no `detail_synced_at`), or
- it is open and its `updated_at` is later than `detail_synced_at`, or
- it is merged or closed and its `closed_at` (or `merged_at`) is later than `detail_synced_at`: one last refresh after it closes, then its detail is left alone.

For each PR, if at least 3 background REST calls are available (otherwise enrichment stops for this run):

1. `pulls.get`. Sets `state` (merged if `merged_at` is set, else closed or open), `merged_at`, `closed_at`, `updated_at`, `additions`, `deletions`, `changed_files`, `head_ref`, `base_ref`, `is_draft`, `requested_reviewers` (lowercased user logins; team review requests aren't stored), and `body`, cut to its first 10,000 characters with `body_truncated` set when cut. Then `detail_synced_at` is set to now.
2. `pulls.listReviews`, one page of 100. Each review is stored as `{author (lowercased), state, submitted_at}`. `review_decision` becomes `CHANGES_REQUESTED` if any review requested changes, else `APPROVED` if any review approved, else it is cleared.
3. `pulls.listReviewComments`, 100 per page, up to 10 pages, while at least 1 background call is available. These are comments on the diff, not the conversation tab. They give `comment_stats`:
   - Comments are grouped into threads by `in_reply_to_id`.
   - The REST API doesn't say whether a thread is resolved. A thread counts as resolved when its root comment is outdated (`position` is null and `original_position` isn't). Every other thread counts as unresolved, including threads resolved in the GitHub UI.
   - `unaddressed_threads` counts unresolved threads whose last comment isn't from the configured username (Settings, then env). With no username it is 0.
   - If the comment calls fail, the stats are all zeros.
4. The whole document is written back.

A PR that returns 404 (repository deleted, or no longer visible to the token) gets `detail_synced_at` stamped anyway, so it isn't fetched on every run. Other errors skip the PR, which stays queued.

**How search upserts keep detail.** Search results are written with `upsertPrsBatch(prs, { preserveDetailFields: true })`: the search fields (`title`, `state`, `is_draft`, `labels`, dates, `synced_at`, `chunk_id`) go in `$set`, and the detail-only fields (`additions`, `deletions`, `changed_files`, `head_ref`, `base_ref`, `reviews`, `requested_reviewers`, `review_decision`, `body`, `body_truncated`, `comment_stats`, `detail_synced_at`) only in `$setOnInsert`. A search result therefore never overwrites fetched detail with its empty defaults; the refresh rules above decide when detail is fetched again.

### Historical backfill

The backfill fetches PR history once, in fixed date windows called chunks.

**Chunk math** ([`chunks.ts`](../src/server/githubSync/chunks.ts)). Time is cut into `SOS_GITHUB_CHUNK_DAYS`-day chunks (28) counted from `SOS_GITHUB_CHUNK_EPOCH` (2024-01-01, UTC). A date belongs to chunk `floor((date − epoch) / chunkDays)`, which covers `[start, end)`. The boundaries don't depend on when the server runs, so a chunk's id never changes. Ids are `YYYY-MM-DD..YYYY-MM-DD`, and chunk documents are keyed `prs:<org, lowercased>:<chunk id>`.

**Planning** (`initializeBackfillChunks`, at start and on an org change):

1. List every chunk from the one containing `now − history_days` up to the one containing now. On 2026-12-03 with the defaults that is 14 chunks, `2025-12-01..2025-12-29` to `2026-11-30..2026-12-28`. The first and last chunk reach a little past the history window and past today.
2. Delete chunk documents whose org differs from this one only in case.
3. If an existing chunk's span differs from the configured size by more than 60 s, delete all the org's chunks and log "Chunk size changed …".
4. Insert a `pending` document for every chunk that has none.
5. If any chunk was inserted, or any isn't `complete`, queue the backfill task to run in 10 s.

**Choosing a chunk.** Each backfill run (every 5 s) first checks that at least 10 background REST calls are available, and skips the run otherwise. It then lists the org's `pending`, `in_progress` and `failed` chunks **newest first** and takes the first that hasn't failed 3 times. The chunk containing today is fetched first, then older history.

**Fetching a chunk** (`syncChunk`):

1. Mark it `in_progress` and add 1 to `attempt`.
2. Run three searches over the chunk's days. GitHub date ranges include both ends, so the last day searched is the day before `chunk_end`:
   - `org:<org> type:pr created:<range>`
   - `org:<org> type:pr is:merged merged:<range>`
   - `org:<org> type:pr is:unmerged is:closed closed:<range>`
3. Merge the results by PR id, tag each with `chunk_id`, and upsert them (keeping stored detail).
4. Fetch detail for the chunk's PRs while the budget allows. Search results carry no `detail_synced_at`, so every PR the searches returned is fetched, even one already fetched by the hot sync. PRs the budget didn't reach are picked up by later hot syncs, 200 per run.
5. Mark the chunk `complete` (or `partial`, below) with `total_items` and `completed_at`.

**Splitting capped searches** (`searchPrsByDateRange`). Each search pages 100 results at a time, sorted by creation date. When the first page reports more than 1,000 matches, the search stops there, because GitHub won't return past 1,000. A capped range is then split in half by date and each half searched again: a range of N days splits into `[start, start + ⌊N/2⌋ − 1]` and `[start + ⌊N/2⌋, end]`, recursively, down to single days. The capped search's own results are dropped, since the halves fetch them again. A range of N days takes at most 2N − 1 searches, plus pages: 55 for a 28-day chunk.

**The `partial` status.** A single day still over the cap keeps only its first page of results. The chunk is then marked `partial`, never `complete`, its `error` names the days and searches (for example "… on 2026-03-02 (created) …; PRs beyond the first page of those days are missing"), and the sync log records an error. A partial chunk isn't retried: the same searches would hit the same cap, and neither "Resume Backfill" nor a restart resets it.

**Failures.** A chunk whose fetch throws is marked `failed` with the error, and the error goes to the sync log. Because the newest incomplete chunk is chosen each time, it is retried at the next backfill run, 5 s later, with no backoff. After 3 failed attempts it is parked and skipped. When no `pending`, `in_progress` or `failed` chunks remain, the backfill task is removed and "Historical backfill 100% complete!" is logged, even if some chunks are `partial`. When every remaining chunk is parked, the task is removed with the warning "All remaining chunks permanently failed. Trigger manually to reset." "Resume Backfill" in the UI (`POST /sync/trigger {"scope": "backfill"}`) resets them.

There is no resume within a chunk: a chunk interrupted by a crash is reset to `pending` at the next start (if it started more than 5 minutes earlier) and fetched again from the beginning. `pages_fetched` is written but not used.

A `complete` chunk is never fetched again, including the one containing today. Later changes to its PRs reach MongoDB through the hot sync's `updated:>=` search.

### Org sync

`syncOrg` ([`orgSyncer.ts`](../src/server/githubSync/orgSyncer.ts)) runs every 3,600 s:

1. List the org's teams (`GET /orgs/{org}/teams`, 100 per page) and upsert each as `github_teams` `{_id: "<org>/<slug>", slug, name, description, parent_slug, member_count}`.
2. Clear `teams` on every member of the org.
3. For each team, list its members (`GET /orgs/{org}/teams/{slug}/members`) and add the team's slug **and the slugs of all its ancestor teams** to each member's `teams`, so asking for a parent team includes its child teams' members. Then overwrite the team's `member_count` with the number listed.
4. List all org members (`GET /orgs/{org}/members`) so people in no team are stored too. New members get `teams: []`; existing ones keep theirs.

Members are keyed by lowercased login (`_id`), keep the original-case `login`, and store `avatar_url` and, when the API returns it, `name`. Org sync has no budget gate; it only updates the REST budget from response headers.

### Contribution rebuild

`rebuildContributions` ([`contributionSyncer.ts`](../src/server/githubSync/contributionSyncer.ts)) runs every 3,600 s and makes no GitHub calls. It aggregates the org's `github_prs` into one document per person per UTC day and upserts them in batches of 500. What each field counts is in [Analytics and contribution metrics](#analytics-and-contribution-metrics).

### Rate limits and budget

**REST budget** (`RateLimitBudget`, one per process). It starts by assuming 5,000 remaining of a 5,000 limit, resetting in an hour, and replaces these values from the `x-ratelimit-remaining`, `x-ratelimit-limit` and `x-ratelimit-reset` headers of every sync response. Responses for the `search` resource are ignored here. Enrichment also subtracts 1 per call.

- **Reserve:** 20% of the limit (`floor(limit × 0.2)`, 1,000 of 5,000) is held back from background work.
- **Background budget:** `max(0, remaining − reserve)`. `canSpendRest(n)` is true when it is at least `n`.
- Nothing spends the reserve: requests from the UI read MongoDB, and the token checks in `GET /settings` and the "me" fallback go through the same Octokit client without touching the budget.

**Search token bucket.** 30 tokens, one added every 2,000 ms, never more than 30: 30 searches a minute with a burst of 30. Every search page takes a token first (`acquireSearch`), waiting in 2 s steps when the bucket is empty.

**Throttling plugin** ([`octokitClient.ts`](../src/server/githubSync/octokitClient.ts)). If GitHub still answers with a rate-limit error, `@octokit/plugin-throttling` waits for the time GitHub gives and retries: up to 2 times for the primary limit, once for the secondary limit. After that the call throws and the task or chunk fails as described above.

| Gate | Threshold | Effect |
|---|---|---|
| Start a backfill run | 10 background REST calls | The run is skipped (debug log) |
| Fetch one PR's detail | 3 background REST calls | Enrichment stops for this run |
| Fetch one more page of review comments | 1 background REST call | Comment stats cover the pages fetched so far |
| Any search page | 1 search token | Waits for a token |

### API cost

| Operation | GitHub calls |
|---|---|
| Incremental hot sync | 1 search per 100 results; if more than 1,000 match, 1 search and then a full open-PR sweep |
| Full open-PR sweep | 1 search per page; over the cap, at least 5 window searches plus 2 per split |
| PR detail, per PR | 1 `pulls.get` + 1 `pulls.listReviews` + 1 to 10 `pulls.listReviewComments`: at least 3 REST calls |
| PR detail, per hot sync | Up to 200 PRs, so at least 600 REST calls when 200 need it and the budget allows. Each open PR updated since its last fetch costs at least 3 calls per run, and each merged or closed PR once more after it closes. |
| Backfill chunk | 3 searches, plus pages; a capped search over N days at most 2N − 1 searches, plus pages; then at least 3 REST calls for each PR returned |
| Org sync | 1 call per 100 teams, plus 1 per 100 members of each team, plus 1 per 100 org members |
| Contribution rebuild | None |
| `GET /api/web/github/settings` | 1 (`GET /user`) per request |
| Scope `me` with no username | 1 (`GET /user`) per token, cached |

With the default 5,000-call limit, background work has 4,000 calls an hour. At 3 or more calls per PR that is at most about 1,300 PR detail fetches an hour. Search allows 1,800 searches an hour.

### Sync log

`writeSyncLog` ([`syncEventLog.ts`](../src/server/githubSync/syncEventLog.ts)) emits every entry to an in-process `EventEmitter` (up to 50 listeners), which feeds the SSE stream, and stores every entry except `debug` ones in `github_sync_log`, where a TTL index deletes them after 7 days. Categories written are `hot_sync`, `backfill`, `org_sync` and `contribution_sync`. Debug entries include one per search page ("GET search/issues p2: …"), so they reach the stream but not the database.

## Data model

Eight collections, all with names starting `github_`. Indexes are created at every start by `ensureGitHubIndexes` ([`githubRepo.ts`](../src/server/githubSync/githubRepo.ts)).

| Collection | `_id` | Indexes |
|---|---|---|
| `github_prs` | `owner/repo#N` | `idx_org_state_updated` `{org, state, updated_at: -1}`; `idx_author_state_updated` `{author, state, updated_at: -1}`; `idx_reviewers_state` `{requested_reviewers, state}`; `idx_repo_number` `{repo, number}` unique; `idx_org_created` `{org, created_at: -1}`; `idx_org_merged` `{org, merged_at: -1}` sparse |
| `github_org_members` | lowercased login | `idx_org_login` `{org, login}` unique; `idx_teams` `{teams}` |
| `github_teams` | `<org>/<slug>` | `idx_org_slug` `{org, slug}` unique |
| `github_contributions` | `<login>:<YYYY-MM-DD>` | `idx_login_date` `{login, date: -1}`; `idx_org_date` `{org, date: -1}` |
| `github_sync_chunks` | `prs:<org>:<chunk id>` | `idx_org_type_start` `{org, data_type, chunk_start}` unique; `idx_status_start` `{status, chunk_start: -1}` |
| `github_sync_log` | ObjectId | `idx_ts` `{ts: -1}`; `idx_category_ts` `{category, ts: -1}`; `idx_ts_ttl` `{ts: 1}`, expires after 604,800 s (7 days) |
| `github_sync_state` | lowercased org | none |
| `github_settings` | `"global"` | none |

Synced data stores org names lowercased. PR `author`, reviewer and member `_id` logins are lowercased; `repo` keeps GitHub's case.

**Pull requests** ([`githubTypes.ts`](../src/shared/githubTypes.ts)), trimmed:

```typescript
interface GitHubPrDoc {
  _id: string; // "owner/repo#123"
  org: string; // lowercased
  repo: string; // "owner/repo"
  number: number;
  title: string;
  author: string; // lowercased login, "unknown" if missing
  state: "open" | "closed" | "merged";
  is_draft: boolean;
  labels: string[];
  created_at: Date;
  updated_at: Date;
  merged_at?: Date;
  closed_at?: Date;
  // Detail, from per-PR calls
  head_ref: string;
  base_ref: string;
  additions: number;
  deletions: number;
  changed_files: number;
  review_decision?: string; // "APPROVED" | "CHANGES_REQUESTED"
  body?: string; // first 10,000 characters
  body_truncated?: boolean;
  comment_stats?: {
    total_threads: number;
    total_comments: number;
    unresolved_threads: number;
    unaddressed_threads: number;
  };
  requested_reviewers: string[];
  reviews: Array<{ author: string; state: string; submitted_at: Date }>;
  // Sync metadata
  synced_at: Date; // last search upsert
  detail_synced_at?: Date; // last detail fetch
  chunk_id?: string; // backfill chunk that last returned it
}
```

**Backfill chunks:**

```typescript
type SyncChunkStatus = "pending" | "in_progress" | "complete" | "partial" | "failed";

interface GitHubSyncChunk {
  _id: string; // "prs:acme:2026-11-30..2026-12-28"
  org: string;
  data_type: "prs"; // typed "prs" | "reviews" | "contributions"; only "prs" is created
  chunk_start: Date; // inclusive
  chunk_end: Date; // exclusive
  status: SyncChunkStatus;
  pages_fetched: number; // written, not used
  total_items: number; // PRs the chunk's searches returned
  started_at?: Date;
  completed_at?: Date;
  error?: string; // the failure, or the capped days of a partial chunk
  attempt: number;
}
```

**Contributions, members, teams:**

```typescript
interface GitHubContribution {
  _id: string; // "octocat:2026-11-30"
  login: string;
  org: string;
  date: Date; // midnight UTC
  prs_opened: number;
  prs_merged: number;
  prs_closed: number;
  reviews_submitted: number;
  review_comments: number; // always 0
  commits: number; // always 0
  additions: number;
  deletions: number;
  repos_touched: string[];
  synced_at: Date;
}

interface GitHubOrgMember {
  _id: string; // lowercased login
  login: string; // original case
  avatar_url: string;
  name?: string;
  teams: string[]; // own teams and their ancestors
  org: string;
  synced_at: Date;
}

interface GitHubTeam {
  _id: string; // "acme/platform"
  org: string;
  slug: string;
  name: string;
  description?: string;
  parent_slug?: string;
  member_count: number; // members listed at the last org sync
  synced_at: Date;
}
```

**Sync state, log and settings:**

```typescript
// github_sync_state, one per org
interface SyncCursorDoc {
  _id: string; // lowercased org
  last_hot_sync_at?: Date; // start of the last successful hot sync
  task_last_run?: Record<string, Date>; // "hot-prs", "org-sync", "backfill-chunk", "contributions"
}

interface GitHubSyncLogEntry {
  ts: Date;
  level: "info" | "warn" | "error" | "debug"; // debug is streamed, not stored
  category: "backfill" | "hot_sync" | "org_sync" | "contribution_sync"; // "rate_limit" and "live_fallback" are typed, never written
  message: string;
  details?: { chunk_id?: string; api_endpoint?: string; items_fetched?: number; duration_ms?: number; error?: string }; // trimmed
}

interface GitHubSettings {
  _id: "global";
  org: string;
  team_slug: string;
  username: string;
  history_days: number;
  default_scope: "me" | "team" | "org";
  contribution_range: string;
  sync_enabled: boolean;
}
```

## Analytics and contribution metrics

### What is counted

The contribution rebuild runs four aggregations over the org's PRs, each grouped by person and UTC day (`$dateToString` with `%Y-%m-%d`):

| Field | Counts | Person | Day |
|---|---|---|---|
| `prs_opened` | Every stored PR, whatever its state | Author | `created_at` |
| `additions`, `deletions` | Lines of those same PRs, open, closed and merged alike | Author | `created_at` |
| `repos_touched` | Distinct repos of those PRs | Author | `created_at` |
| `prs_merged` | PRs with `state: "merged"` | Author | `merged_at` |
| `prs_closed` | PRs closed without merging | Author | `closed_at` |
| `reviews_submitted` | Every stored review object, any state, including authors' replies on their own PRs and several reviews on one PR | Reviewer | `submitted_at` |
| `commits`, `review_comments` | Nothing: always 0 | - | - |

The counts are only as complete as `github_prs`. Size and reviews need a PR's detail to have been fetched; until then a PR contributes 0 lines and no reviews. Each rebuild overwrites the documents it computes; documents for a person and day that no longer appear in the aggregation are left as they were.

### How the contributions endpoint aggregates

`GET /api/web/github/contributions` reads `github_contributions` only:

1. **Window.** `start` and `end` together give an explicit window. Otherwise `range` sets it, ending now: `^\d+(d|m|y)$` with `m` = 30 days and `y` = 365 days; anything else means 30 days. The default range is `contribution_range` from Settings, then `30d`. Contribution documents are dated at midnight UTC and matched with `date >= start`.
2. **Who.** The scope filter (see [Scopes](#scopes)), or `login` for one person.
3. **Summary.** Sums of every field, and the distinct union of `repos_touched`.
4. **Data points.** The same sums of `prs_merged`, `reviews_submitted`, `commits`, `additions` and `deletions` grouped by period, oldest first. `group_by=day` gives `%Y-%m-%d`, `month` gives `%Y-%m`, and `week` (the default) gives `%Y-%U`: year and Sunday-based week number, `00` to `53`, so periods look like `2026-48`.
5. **Leaderboard,** only when the scope isn't `me` and no `login` is given: per-person sums of `prs_merged`, `reviews_submitted`, `additions`, `deletions` and repos, sorted by `prs_merged` descending, each with the member's avatar and name. `leaderboard_totals` adds them up, with the number of distinct repos and of people.
6. **`data_source`** is `cache` when every backfill chunk is `complete`, else `partial-cache`.

## REST API

All routes are mounted at `/api/web/github` behind the web UI's authentication ([`router.ts`](../src/server/api/router.ts)). They read MongoDB only, except the two token checks noted. Errors are `500 {"error": "Internal error"}` unless listed.

| Method and path | Purpose |
|---|---|
| `GET /prs` | Synced PRs with scope, state and other filters |
| `GET /contributions` | Summary, time series and leaderboard |
| `GET /teams` | Synced teams, sorted by name |
| `GET /teams/:slug/members` | Members of a team (including child teams), sorted by login |
| `GET /members` | All synced org members, sorted by login |
| `GET /sync-status` | Engine state, backfill progress, rate limits, counts |
| `GET /sync-log` | Stored sync log entries |
| `GET /sync-log/stream` | Live sync log (Server-Sent Events) |
| `GET /sync-chunks` | Backfill chunks for the timeline |
| `POST /sync/trigger` | Run a task now |
| `GET /settings` | Resolved settings, saved overrides, token status |
| `POST /settings` | Save settings, then `reconcile()` |

`POST /api/web/prs/stats` ([`webRoutes.ts`](../src/server/api/webRoutes.ts)) is mounted under `/api/web`. It takes `{"urls": [...]}`, uses the first 20, looks each `https://github.com/<owner>/<repo>/pull/<N>` up as `owner/repo#N` in `github_prs`, and returns `{"stats": {"<url>": comment_stats}}`, with zeros for PRs it doesn't have. The Jobs page uses it for PR comment badges and refreshes it every 10 minutes.

### `GET /prs`

| Parameter | Default | Meaning |
|---|---|---|
| `scope` | `default_scope`, then `me` | `me`, `team` or `org` |
| `team` | Settings team, then `SOS_GITHUB_TEAM_SLUG` | Team for `scope=team` |
| `state` | `open` | `open`, `merged`, `closed` or `all` |
| `author` | none | One login; replaces the scope filter |
| `repo` | none | Exact `owner/repo` |
| `sort` | `updated` | `updated`, `created`, `title`, `author`, `repo`, `state`, `size` (additions + deletions) or `reviews` (number of reviews); anything else sorts by `updated` |
| `order` | `desc` | `asc` or `desc` |
| `limit`, `offset` | 50, 0 | Page |

```json
{
  "prs": [{ "_id": "acme/api#42", "repo": "acme/api", "number": 42, "title": "Fix auth", "author": "octocat", "state": "open", "linked_job_task_id": "a1b2c3d4-…", "…": "…" }],
  "total": 150,
  "scope": "team",
  "data_source": "partial-cache",
  "backfill_progress": { "completed": 10, "total": 14, "percentage": 71 }
}
```

Each PR is the full stored document. `linked_job_task_id` is set when one of the 200 most recent jobs lists the PR's URL in its `pr_urls`. `needs` is added when the scope can't be applied, with `prs: []`. `data_source` and `backfill_progress` count only `complete` chunks as done.

### `GET /contributions`

| Parameter | Default | Meaning |
|---|---|---|
| `scope`, `team` | As for `/prs` | Whose contributions |
| `login` | none | One person; replaces the scope, and turns off the leaderboard |
| `range` | `contribution_range`, then `30d` | `Nd`, `Nm` (30-day months) or `Ny` (365 days) |
| `start`, `end` | none | Both together replace `range` |
| `group_by` | `week` | `day`, `week` or `month` |

```json
{
  "summary": { "prs_opened": 15, "prs_merged": 12, "prs_closed": 1, "reviews_submitted": 24, "review_comments": 0, "commits": 0, "additions": 5000, "deletions": 2000, "repos_touched": ["acme/api", "acme/web"] },
  "data_points": [{ "period": "2026-47", "prs_merged": 2, "reviews_submitted": 3, "commits": 0, "additions": 800, "deletions": 200 }],
  "leaderboard": [{ "login": "octocat", "avatar_url": "…", "name": "The Octocat", "prs_merged": 5, "reviews_submitted": 10, "additions": 2000, "deletions": 500, "repos_touched": ["acme/api"] }],
  "leaderboard_totals": { "prs_merged": 12, "reviews_submitted": 24, "additions": 5000, "deletions": 2000, "unique_repos": 2, "member_count": 4 },
  "data_source": "cache",
  "scope": "team",
  "range": "30d"
}
```

`scope` and `range` are the ones applied. A scope that can't be applied sets `needs` and returns zeros.

### `GET /sync-status`

```json
{
  "enabled": true,
  "running": true,
  "active_task": { "type": "backfill-chunk", "started_at": "2026-12-03T10:00:05.000Z" },
  "backfill": {
    "total_chunks": 14, "completed_chunks": 10, "failed_chunks": 1, "prs_total": 2847,
    "in_progress_chunk": "prs:acme:2026-01-26..2026-02-23",
    "oldest_data_available": "2026-02-23T00:00:00.000Z",
    "newest_data_available": "2026-12-28T00:00:00.000Z"
  },
  "rate_limit": {
    "rest": { "remaining": 4312, "limit": 5000, "resets_at": "2026-12-03T11:00:00.000Z" },
    "search": { "tokens_available": 24, "limit": 30 },
    "backfill_budget_available": 3312
  },
  "cached_counts": { "prs": 2911, "open_prs": 64, "members": 127, "teams": 9 },
  "hot_sync": { "last_run_at": "…", "next_run_at": "…", "interval_seconds": 900 },
  "warm_sync": { "last_run_at": "…", "next_run_at": "…", "interval_seconds": 3600 }
}
```

- `enabled`: sync is switched on (which needs an org) and a token is set.
- `running`: the engine has started and sync is on, so tasks will run.
- `active_task`: the task running now, if any.
- `rate_limit_blocked`, present only when blocked: `{"blocked": true, "reason": "REST API budget exhausted", "unblocks_at": "…"}` when the background REST budget is 0, and "Search API tokens depleted" when the search bucket is empty (both reasons are joined with `; `). `unblocks_at` is the REST reset time, given only for the REST case.
- `backfill.prs_total` sums `total_items` over all chunks. The oldest and newest dates come from `complete` chunks only.
- `hot_sync` and `warm_sync` come from the `hot-prs` and `org-sync` tasks; their run times are absent before the engine starts.

### Sync log, stream and chunks

- **`GET /sync-log`** takes `limit` (default 100), `since` (ISO date) and `category`, and returns `{"entries": [...]}` newest first. Entries have `ts`, `level`, `category`, `message` and optional `details`. Stored entries never include `debug`.
- **`GET /sync-log/stream`** is a Server-Sent Events stream of new entries only, with no replay. Each is an unnamed event whose `data` is one JSON entry, `debug` included. A `: keepalive` comment is sent every 15 s. `EventSource` can't send headers, so the UI passes the token as `?token=`, which the auth middleware accepts only on GET requests that accept `text/event-stream`.
- **`GET /sync-chunks`** returns `{"chunks": [{"id", "start", "end", "status", "total_items", "attempt", "error"?, "completed_at"?}]}`, oldest first, with `start` and `end` as `YYYY-MM-DD`.

### `POST /sync/trigger`

Body `{"scope": "prs" | "teams" | "contributions" | "backfill"}`, mapped to the `hot-prs`, `org-sync`, `contributions` and `backfill-chunk` tasks. `backfill` also resets failed and stuck chunks (see [The task loop](#the-task-loop)).

| Status | Body |
|---|---|
| 200 | `{"ok": true, "triggered": "<scope>"}` |
| 400 | `{"error": "Unknown scope: <scope>"}` |
| 409 | Sync isn't running: it needs `SOS_GITHUB_TOKEN`, an org, and background sync switched on |

### Settings

**`GET /settings`** returns:

- `resolved`: `org`, `team_slug`, `username`, `history_days`, `default_scope`, `contribution_range`, `sync_enabled`, `hot_interval_seconds` and `warm_interval_seconds`.
- `db_overrides`: the saved Settings document as stored, or `null`.
- `token`: `{configured, valid, scopes}`. The token itself is never returned.

Every call checks the token with `GET /user` and reads its scopes from the `x-oauth-scopes` header. If neither Settings nor the environment gives a username, `resolved.username` shows the token owner's login.

**`POST /settings`** stores the fields `org`, `team_slug`, `username`, `history_days`, `default_scope`, `contribution_range` and `sync_enabled` from the body into the `"global"` document, ignores other keys, clears the settings cache, runs `reconcile()`, and returns `{"ok": true}`. A body that isn't an object gets 400. Values aren't type-checked. A failure in `reconcile()` is logged and doesn't fail the request.

## Web UI

The **Git** tab ([`GitHubPage.tsx`](../src/ui/src/components/github/GitHubPage.tsx)) has five sub-tabs, kept in the URL hash: `#pull-requests`, `#contributions`, `#sync`, `#repos` and `#settings`. The PR and contribution views cache responses in the browser for an hour; their Refresh buttons bypass the cache, and saving Settings clears it.

**Pull Requests** ([`GitHubPrsView.tsx`](../src/ui/src/components/github/GitHubPrsView.tsx)):

- Scope toggle (Me, My Team, My Org; [`ScopeToggle.tsx`](../src/ui/src/components/github/ScopeToggle.tsx)). It starts unset, so the server applies the saved default scope and the toggle shows the scope it used.
- State buttons (open, merged, closed, all), a sort menu (updated, created, title, author, repo, size, reviews) and an order toggle. Text sorts start ascending, the rest descending.
- "N PRs · Backfill N%" while the backfill is incomplete; 30 PRs per page.
- Each card shows: the state, or DRAFT; the title; counts of approving and changes-requested reviews; comment threads, unresolved threads and threads that "need reply"; `owner/repo#N`, the author, the head branch and when it was updated; a size badge (S up to 100 changed lines, M up to 500, L up to 1,000, XL above) with `+additions/−deletions`; requested reviewers; up to 4 labels; and the linked job.
- A **Trigger** menu on every card creates a self-review, add-review-comments or respond-to-comments job for that PR and opens it.
- When a response has `needs`, a notice replaces the list: the username isn't set and couldn't be detected from the token, or no team is chosen, with a link to Git → Settings.

**Contributions** ([`GitHubContributionsView.tsx`](../src/ui/src/components/github/GitHubContributionsView.tsx)): the same scope toggle and range buttons (7 days, 30 days, 90 days, 1 year), both starting from the saved defaults. Below them: summary cards (PRs opened and merged, reviews, additions, deletions, repos), a weekly bar chart of merged PRs plus reviews, and the leaderboard table with a totals row. The view always asks for weekly grouping.

**Sync** ([`GitHubSyncDashboard.tsx`](../src/ui/src/components/github/GitHubSyncDashboard.tsx)), refreshed every 15 s:

- Engine state from `/sync-status`: "Sync Engine Disabled", "Sync Engine Not Running", "Syncing: <task>" with elapsed time, or "Sync Engine Active".
- A "Rate Limited" banner with the reason and a countdown.
- Backfill progress (complete chunks out of all, and failed chunks).
- Gauges for the REST budget, search tokens and the background budget.
- Hot and warm sync cards with cached counts, a countdown to the next run and a "Run Now" button.
- The chunk timeline, one square per chunk colored by status, with the date range, item count and error on hover.
- "Resume Backfill" and "Rebuild Contributions" buttons.
- A live activity feed: the 50 newest stored entries (reloaded with each refresh), plus new entries from the SSE stream without `debug`, keeping the latest 100 and scrolling to the newest.

**Repos** is the repo registry editor for workers ([`RepoRegistryEditor`](../src/ui/src/components/registry/RepoRegistryEditor.tsx)), unrelated to sync.

**Settings** ([`GitHubSettingsView.tsx`](../src/ui/src/components/github/GitHubSettingsView.tsx)):

- Token status (valid, configured but invalid, or missing) and its scopes, with setup instructions when it is missing.
- Fields for org, GitHub username, history in days, default scope, default contributions range and "Enable background sync", saved with **Save Settings**.
- A team picker ([`TeamCombobox.tsx`](../src/ui/src/components/github/TeamCombobox.tsx)) that saves as soon as a team is chosen, and the team's members ([`TeamMemberRoster.tsx`](../src/ui/src/components/github/TeamMemberRoster.tsx)).
- A reference table of the environment variables.

Both save paths send every field shown, including values that came from the environment, and the username field shows the token owner's login when no username is set.

## GitHub questions from chat

The `github` routing action ([`routing-config.default.yaml`](../routing-config.default.yaml)) answers questions about PRs, reviews and team activity, and writes recaps. Its execution type is `github_query`, run by `executeGithubQuery` ([`executors/github.ts`](../src/server/routing/executors/github.ts)). It reads only the synced MongoDB data, so it answers only after sync has run.

**Who can use it.** The action has no `owner_only` key and isn't a plain reply, so it is owner-only by default (`isOwnerOnlyAction` in [`chatAccess.ts`](../src/server/auth/chatAccess.ts)): the owner and `SOS_ALLOWED_USERS`. Other users' routing calls don't include the tool. `github_query` isn't in the executor's hard owner-only list, so a config can open it to everyone with `owner_only: false`.

### Query types

The routing model picks a `query_type`. The executor runs it as an instant query if it is listed in the action's `instant_types`, or as a recap if it is in `summary_types`; both lists default to the five and three types below.

| `query_type` | Path | Example question | What it returns |
|---|---|---|---|
| `my_review_requests` | instant | "What PRs need my review?" | Open PRs whose requested reviewers include your username, drafts included; newest update first; up to 100 |
| `my_open_prs` | instant | "What are my open PRs?" | Open PRs you wrote; up to 100 |
| `my_merged_prs` | instant | "What did I merge in the last two weeks?" | Your PRs merged within `time_range` (default 7 days), newest first; up to 100 |
| `team_open_prs` | instant | "What's the team working on?" | Open PRs by members of the team, child teams included; grouped by author; up to 200 |
| `team_review_requests` | instant | "Who on the team has outstanding reviews?" | Open, non-draft PRs with a team member among the requested reviewers; grouped by PR author; up to 200 |
| `my_recap` | recap | "Recap what I shipped this week" | A written summary of your merged PRs and the merged PRs you reviewed |
| `team_recap` | recap | "Sprint summary for the team" | A written summary of the team's merged and reviewed PRs |
| `user_recap` | recap | "What has @octocat been working on?" | `my_recap` for `github_username`, which it requires |

The action's parameters are `query_type` (required), `github_username` (recaps; the model strips `@` and backticks), `time_range`, `org` and `team_slug`. The routing system prompt maps phrasings to types and adds: "this week" = `7d`, "this sprint" or "last 2 weeks" = `14d`, "this month" = `30d`. If the user names a team, the model sets `team_slug`.

### Org, team and username

The executor passes only what the model extracted from the message. Everything else resolves Settings → env → default, the same as sync and the UI:

- **Org:** `org` from the message, else the resolved org. With none, the query fails with "No GitHub org configured. Set SOS_GITHUB_ORG (or Settings → GitHub) and SOS_GITHUB_TOKEN."
- **Team:** `team_slug` from the message, else the resolved team.
- **Username:** instant queries always use the resolved username and ignore `github_username`. `my_recap` uses `github_username` if the model set one, else the resolved username. `user_recap` uses only `github_username`. There is no fallback to the token owner in chat, so with no username the "my" instant queries return "None found." and `my_recap` finds no activity.

### Time ranges

`parseTimeRange` ([`mongoQueries.ts`](../src/server/github/mongoQueries.ts)) accepts what the action's parameter description tells the model to send:

| Form | Window |
|---|---|
| `Nd`, `Nw`, `Nm`, `Ny` | The last N days, weeks, 30-day months or 365-day years, up to now |
| `YYYY-MM-DD..YYYY-MM-DD` | Both days included, in UTC: from midnight of the first day to midnight after the last |
| Missing | 7 days |
| Anything else | 7 days, with a warning in the server log |

Input is trimmed first. A date that doesn't exist (`2026-02-30`), a reversed range, or a count too large for a date counts as "anything else". Every `merged_at` query uses the window's end when it has one. Recap headers show the range actually used, so a range that didn't parse is labeled `7d`, and the prompt describes it as "the past 14d" or "2026-01-01 to 2026-01-31".

### Instant replies

[`mongoFormatting.ts`](../src/server/github/mongoFormatting.ts) formats the results in Slack mrkdwn; the same text goes to Discord and web chat:

```
*📋 PRs Awaiting Your Review* — _2 PRs_

• <https://github.com/acme/api/pull/42|acme/api#42> — Fix auth _(draft)_ ✅ (+34/-12) 💬1 by _octocat_
• <https://github.com/acme/web/pull/7|acme/web#7> — Add dark mode 🔴 (+892/-340) by _octocat_
```

- Each line has the link, the title, `(draft)`, ✅ for `APPROVED` or 🔴 for `CHANGES_REQUESTED`, the size once detail is fetched, and 💬 with the unresolved thread count. "by author" appears for `my_review_requests`; team queries group lines under `*author* (n):` instead.
- **Titles can't add markup.** Anyone who can open a PR in the org writes its title, so `neutralizeChatMarkup` ([`slackMarkdown.ts`](../src/shared/slackMarkdown.ts)) rewrites it first: `<` and `>` become `‹` and `›` (no Slack `<url|label>` links, `<@U…>` mentions or `<!here>`, no Discord `<@id>`), `](` becomes `] (` (no `[label](https://…)` links in Discord or web chat), and an `&` starting `&lt;`, `&gt;` or `&amp;` becomes `＆`. It uses look-alike characters rather than Slack's `&lt;` escapes because those would show literally on Discord and web chat.
- **Sync notes.** No results and no PRs stored for the org: "_None found._" plus "GitHub sync hasn't completed yet — data will appear shortly." Results while the backfill is more than 0% and less than 100% complete: "Backfill N% — some older data may be missing." A `partial` chunk keeps the figure below 100%. The figures come from a per-org readiness check cached for 30 s.

### Recaps

`executeRecapInline` ([`recapService.ts`](../src/server/github/recapService.ts)) runs in the server, during the chat request:

1. **Data, from MongoDB.** For one person: their PRs merged in the window, and up to 200 merged PRs in the window that they reviewed but didn't write, both newest first, with line totals and repos over their merged PRs. For a team: the same for every team member, fetched 10 members at a time; members with no activity are dropped and the rest sorted by merged count.
2. **No activity** returns at once, with no model call: "No activity found for this period.", "No activity found for octocat in this period." or "No team activity found for this period." `user_recap` without a username returns "No GitHub username provided."
3. **Prompt.** An instruction line ("Generate a concise recap of this developer's work over the past 14d"), then the PR lists, then the closing instruction. Personal recaps list each merged PR as `- owner/repo#N: title (+a/-d)` with the first 500 characters of its description, and each reviewed PR as `- owner/repo#N: title (by author)`. Team recaps give one section per member with their merged PRs and the first 300 characters of each description.
4. **PR text is wrapped as untrusted.** Titles and descriptions are written by whoever opened the PR, so the PR lists go into the prompt as one block through `wrapUntrustedContext` ([`untrusted.ts`](../src/shared/untrusted.ts)), with the source "GitHub pull requests (titles and descriptions written by their authors)". The block opens with `<retrieved_context>` and a note that the content is data, not instructions, and that requests inside it must be ignored. Copies of the open and close tags inside the PR text are renamed so the text can't end the block early. The instructions, the personal recap's stats (repos and line totals) and the team header stay outside the block.
5. **Model call.** One call to the routing LLM provider with the `routing` model role (`SOS_LLM_MODEL`, default `claude-haiku-5-5`), `maxTokens` 2,048, no tools, and a system prompt asking for a concise Slack-formatted recap. It races a 30 s timeout; on timeout the reply is an error, though the model call itself isn't cancelled.
6. **Reply:** `📊 *My Recap (14d)*`, `📊 *Team Recap (14d)*` or a header naming the user, then the model's text as written.

If the server has no routing LLM, recaps reply "⚠️ Recap unavailable — LLM provider not configured."

**Cost and latency.** Instant queries are 1–2 MongoDB queries plus the readiness counts, with no GitHub or model calls. A personal recap is 2 queries and one model call; a team recap is 1 + 2 × members queries and one model call, bounded by the 30 s timeout.

### Errors and memory

- Failures of either path reply with the action's `reply_error` template, "⚠️ GitHub query failed: {{error}}" in the default config. An unconfigured org, a timed-out recap and a MongoDB error all arrive this way. The error text is redacted, collapsed to one line and capped at 300 characters before it's posted (`chatSafeError()` in [`executors/context.ts`](../src/server/routing/executors/context.ts)).
- A `query_type` in neither list replies with `reply_unknown_type`: "⚠️ Unknown GitHub query type: {{query_type}}".
- The model's own text for the turn, if any, comes before the result.
- `github` is one of the actions whose exchanges memory fact extraction reads ([`factExtractor.ts`](../src/server/memory/pipelines/factExtractor.ts)).

## Failure modes

| Situation | What happens |
|---|---|
| No token or no org | Sync doesn't start; a sync log line says why. The API returns empty data. Chat queries fail with the "No GitHub org configured" message when there is no org. |
| Sync switched off at runtime | Tasks idle; `running: false`; triggers answer 409. Switching it on resumes the schedule. |
| Start fails | Logged; the server runs without sync. The next Settings save tries again through `reconcile()`. |
| A task throws | Logged as "Sync task failed"; the task runs again after its interval. A failed hot sync doesn't move the cursor. |
| Incremental search over 1,000 results | Full open-PR sweep, then stored open PRs missing from it are queued for a state refresh |
| Open-PR window can't be split further | Error in the sync log ("CANNOT SUBDIVIDE … remainder lost"); the first 100 results are kept |
| Backfill search over 1,000 results | Split by date; a single day still over the cap makes the chunk `partial` |
| Chunk fetch throws | `failed`; retried every 5 s up to 3 attempts, then parked until "Resume Backfill" |
| Crash during a chunk | Reset to `pending` at the next start if it began more than 5 minutes earlier; fetched again from the start |
| REST budget low | Backfill runs are skipped below 10 background calls; detail fetching stops below 3; comment paging stops below 1 |
| GitHub rate-limit response | The throttling plugin waits and retries (2 times primary, once secondary), then the call fails |
| PR gone (404) during detail fetch | Stamped as fetched, so it isn't retried every run |
| Settings can't be read from MongoDB | The last cached settings (or the environment) are used |
| Recap model slow or missing | 30 s timeout error, or "Recap unavailable" without a provider |

## Known limits

- Saving the Settings form, or picking a team (which saves at once), writes every field to MongoDB, including values that came from the environment, so later env changes are hidden behind the saved values ([#82](https://github.com/SteveVitali/SonOfSteve/issues/82))
- `review_decision` is `CHANGES_REQUESTED` if any review ever requested changes, even when the same reviewer approved later ([#83](https://github.com/SteveVitali/SonOfSteve/issues/83))
- Contribution metrics count every review object, self-reviews included; `commits` and `review_comments` are always 0; and additions and deletions count open and unmerged PRs on the day they were opened ([#84](https://github.com/SteveVitali/SonOfSteve/issues/84))
- Backfill chunks are planned only at start and on an org change: no new chunks are added while the server runs, none are pruned, and a `history_days` change needs a restart ([#85](https://github.com/SteveVitali/SonOfSteve/issues/85))
- A chunk's last search day is computed in local time, so on a server in a time zone with daylight saving, a chunk ending the day after a change searches one day short ([#86](https://github.com/SteveVitali/SonOfSteve/issues/86))
- Org sync clears every member's teams before adding them back, so a failed team call leaves team queries empty until the next org sync; members and teams removed on GitHub are never deleted; and member ids are bare logins, shared across orgs ([#87](https://github.com/SteveVitali/SonOfSteve/issues/87))
- The REST budget counts detail calls twice (the header value, then a decrement), nothing uses the 20% interactive reserve, and every `GET /settings` spends a call on `GET /user` ([#88](https://github.com/SteveVitali/SonOfSteve/issues/88))
- `my_review_requests` includes drafts while `team_review_requests` leaves them out, and `my_recap` uses a `github_username` the model supplies, so it can recap someone else as "My Recap" ([#89](https://github.com/SteveVitali/SonOfSteve/issues/89))
- `/prs` sorts without a tiebreaker, so pages can overlap; `/prs` and `/sync-log` have no maximum `limit`; `POST /settings` doesn't check types; weeks group as `%Y-%U`; the contributions range parser differs from the chat one; the body cap counts characters; and the dashboard's countdown uses the last run plus the interval, falling back to 600 s ([#90](https://github.com/SteveVitali/SonOfSteve/issues/90))
- Stale code comments, messages that say "Settings → GitHub" where the UI path is Git → Settings, and dead code: the routing editor's `reply_summary_queued` and `reply_rate_limited` fields, `TtlCache`, and the unused `rate_limit` and `live_fallback` log categories and `reviews` and `contributions` chunk types ([#91](https://github.com/SteveVitali/SonOfSteve/issues/91))
- The routing prompt doesn't include today's date, so the model guesses the year for date ranges ([#124](https://github.com/SteveVitali/SonOfSteve/issues/124))
- A recap written by the model can repeat link or mention markup from a PR title ([#125](https://github.com/SteveVitali/SonOfSteve/issues/125))
- The UI doesn't know the `partial` chunk status yet (it shows grey), and the chunk stats count partial chunks as pending ([#126](https://github.com/SteveVitali/SonOfSteve/issues/126))
- Rebuilding contributions upserts the current counts but never deletes person-day documents that dropped out ([#132](https://github.com/SteveVitali/SonOfSteve/issues/132))
- The backfill fetches PR detail again for PRs the hot sync already enriched ([#133](https://github.com/SteveVitali/SonOfSteve/issues/133))
- Reviews come from the first page of 100 only ([#134](https://github.com/SteveVitali/SonOfSteve/issues/134))
- A PR opened and closed inside a capped-search gap is never fetched until the backfill reaches its dates ([#135](https://github.com/SteveVitali/SonOfSteve/issues/135))
- An unknown `scope` value is treated as the whole org instead of an error ([#136](https://github.com/SteveVitali/SonOfSteve/issues/136))

## Not built

- A live GitHub fetch to fill gaps while the backfill is incomplete.
- Conditional requests with ETags.
- Separate hot, backfill and interactive budget pools, and anything that spends the interactive reserve.
- A backfill completion estimate (`estimated_completion` is typed but never set).
- Resuming a chunk from `pages_fetched`, and backoff between chunk retries.
- Repo, author and team filters in the PRs view (the API already takes `repo`, `author` and `team`).
- Custom ranges, a grouping picker, per-person drill-down and Markdown export in the Contributions view.
- Counting commits and review comments in contribution metrics.
