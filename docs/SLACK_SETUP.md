# Slack App Setup

## Create the Slack App

1. Go to [api.slack.com/apps](https://api.slack.com/apps) → **Create New App** → **From a manifest**, pick your workspace, and paste [`slack-app-manifest.yaml`](slack-app-manifest.yaml). It turns on Socket Mode, subscribes to `app_mention`, and lists each bot scope with why it's needed.
2. **Basic Information → App-Level Tokens:** generate a token with the `connections:write` scope → `SLACK_APP_TOKEN` (`xapp-...`). A manifest can't create this one.
3. **Install App:** install it to your workspace and copy the **Bot User OAuth Token** → `SLACK_BOT_TOKEN` (`xoxb-...`).
4. Find the bot's user ID → `SLACK_BOT_USER_ID` (`U...`):
   ```bash
   curl -s -H "Authorization: Bearer $SLACK_BOT_TOKEN" https://slack.com/api/auth.test | jq -r .user_id
   ```
   Or click the bot in a channel → "View app details" → copy the member ID.
5. **Invite the bot** to the channels where you want to @-mention it.

**Keep `app_mention` as the only event.** Don't add `message.channels` or `message.groups`: the bot should only receive messages that mention it. It reads thread history through the API when it's mentioned, not through events.

**Updating an existing app:** paste the manifest under **App Manifest**, then reinstall the app so the new scopes take effect.

## Finding Your Slack User ID

Click your name in Slack → "Profile" → "⋯" → "Copy member ID". Set it as `SOS_OWNER_ID`.

## LLM-Powered Message Routing

An LLM provider is required for the bot to act on mentions: every @-mention is routed through an LLM ("Steve" — a snarky staff engineer persona) that classifies intent before acting:

| Intent | Example | What happens |
|--------|---------|--------------|
| Coding task | "fix the login bug in auth module" | Creates a job |
| Status check | "what's the status of abc123?" | Looks up the job and replies |
| Cancel | "cancel that last job" | Cancels the job |
| Retry | "retry abc123" | Re-queues a failed job |
| List | "show me recent jobs" | Lists recent jobs |
| Chat | "hey what can you do?" | Responds conversationally |

Son of Steve supports **two LLM provider backends** for message routing. Choose whichever fits your setup:

### Option A: Anthropic API (default)

Best for open-source / individual users. Calls the Anthropic API directly; this is the default whenever `SOS_LLM_BASE_URL` isn't set.

```bash
# .env
ANTHROPIC_API_KEY=sk-ant-...                    # or SOS_LLM_API_KEY
SOS_LLM_MODEL=claude-haiku-5-5                  # optional, this is the default
```

1. Get an API key from [console.anthropic.com](https://console.anthropic.com)
2. Add the key to your `.env` as shown above
3. Restart the server

### Option B: OpenAI-Compatible / LiteLLM

Best for teams that run a shared LLM proxy (e.g., [LiteLLM](https://docs.litellm.ai/)). Works with any service that exposes the OpenAI Chat Completions API with tool calling support.

```bash
# .env
SOS_LLM_PROVIDER=openai_compatible                 # optional: implied by SOS_LLM_BASE_URL
SOS_LLM_MODEL=anthropic/claude-sonnet-5-5          # model string your proxy expects
SOS_LLM_BASE_URL=https://litellm.example.com       # your LiteLLM / OpenAI-compatible endpoint
SOS_LLM_API_KEY=your-bearer-token                   # sent as Authorization: Bearer <token>
```

The API key is sent via the standard `Authorization: Bearer <token>` header. Check with your proxy admin for the correct model string and endpoint URL.

### No LLM Key

Without an API key (`SOS_LLM_API_KEY` / `ANTHROPIC_API_KEY`), message routing is disabled: the server logs a warning at startup and @-mentions receive an error reply instead of being acted on. Jobs can still be created via the web UI or API.

## Thread Context & File Attachments

When someone @-mentions the bot in a Slack thread, the bot automatically:

1. **Fetches thread history** — reads the thread's first message and its newest ones, up to `SOS_MAX_THREAD_MESSAGES` (default 20)
2. **Downloads file attachments** — images, logs, configs, etc. attached to thread messages, newest-first up to `SOS_MAX_ATTACHMENT_SIZE_MB` (default 10MB)
3. **Sends images to the routing LLM** — the LLM can "see" screenshots via vision, helping it understand UI bugs and generate better task descriptions
4. **Passes all files to the worker** — every attachment (regardless of type) is stored in the job document and written to `.sonofsteve/attachments/` in the worktree so Claude Code can inspect them

```bash
# .env (optional — these are the defaults)
SOS_MAX_THREAD_MESSAGES=20        # max thread messages to fetch for context
SOS_MAX_ATTACHMENT_SIZE_MB=10     # max total file size per job (newest files preferred)
```

> **Note:** File downloads need the `files:read` scope, which the manifest includes.
