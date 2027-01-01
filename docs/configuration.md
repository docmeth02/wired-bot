# Configuration

This page lists every setting for wired-bot and explains what it changes. Use it as a reference when [First steps with the bot](first-steps.md) is not enough.

wired-bot reads `.env` (via Bun/its dotenv loader, unless overridden by
`WIRED_ENV_FILE`) plus process environment variables. Environment variables
explicitly set by the shell/container take precedence where documented.
Keep `.env` at mode `0600` and never commit it, a real password file, or API
keys.

Copy [`.env.example`](../.env.example) as a starting point. The sections below
list every supported variable, its default, and its behavior.

## Contents

| Section | What you find there |
| --- | --- |
| [Wired connection and TLS](#wired-connection-and-tls) | Server address, login, certificate checking, and timeouts. |
| [Bot identity and write gates](#bot-identity-and-write-gates) | Nick, status, avatar, and whether the bot may write. |
| [Plugins and data](#plugins-and-data) | Plugin loading, data directories, and state. |
| [Streaming, budgets, and queues](#streaming-budgets-and-queues) | Reply speed, limits, cooldowns, and context size. |
| [Triggers, admin, reactions, and news](#triggers-admin-reactions-and-news) | When the bot reacts and who can administer it. |
| [Private chat auto-join](#private-chat-auto-join) | Joining chats when invited. |
| [LLM endpoint and transport](#llm-endpoint-and-transport) | Model endpoint, presets, tools, and streaming. |
| [Example configurations](#example-configurations) | Complete `.env` examples. |

## Wired connection and TLS

| Variable | Default | Purpose |
| --- | --- | --- |
| `WIRED_ENV_FILE` | `.env` in working directory | Optional path to a specific env file. Relative paths are resolved from the working directory, then the project directory. If set but unreadable, startup fails. |
| `WIRED_SERVER_URL` | — (required) | Wired server address. Accepts `wired://host:port`, `wireds://host:port`, `tls://host:port`, or `host:port` (default port `2000`). No path is allowed. Inside a container use a reachable host such as `host.docker.internal:2000`, not `localhost`. |
| `WIRED_USERNAME` | `guest` | Wired login name. |
| `WIRED_PASSWORD` | empty | Wired password. Prefer `WIRED_PASSWORD_FILE` for secrets. |
| `WIRED_PASSWORD_FILE` | — | Path to a file containing the password (one trailing newline is stripped). |
| `WIRED_TLS_FINGERPRINT` | — | SHA-256 certificate pin; accepts `sha256:<64 hex>` or 64 hex characters (colons/spaces ignored). Required for self-signed servers unless using `WIRED_TLS_CA` or `WIRED_TLS_INSECURE=1`. If empty, the bot logs the observed fingerprint on startup and the `fingerprint` CLI prints `WIRED_TLS_FINGERPRINT=sha256:...`. |
| `WIRED_TLS_FINGERPRINT_FILE` | — | File containing the fingerprint; takes precedence over `WIRED_TLS_FINGERPRINT`. |
| `WIRED_TLS_CA` | — | CA certificate file for verification. |
| `WIRED_TLS_INSECURE` | `0` | `1` disables certificate verification. Logged as a warning; avoid in production. |
| `WIRED_SERVER_NAME` | — | Optional TLS SNI/server name override. |
| `WIRED_TRANSFER_PORT` | server port + 1 | Optional transfer port. |
| `WIRED_HEARTBEAT_MS` | `30000` | Keepalive interval. |
| `WIRED_KEEP_ACTIVE_MS` | `0` | Optional keep-active interval (`0` disables). |
| `WIRED_EVENT_BUFFER` | `1024` | In-memory event buffer size. |
| `WIRED_COMMAND_TIMEOUT_MS` | `60000` | Wired command timeout. |
| `WIRED_CONNECT_TIMEOUT_MS` | `10000` | TCP/TLS connection timeout. |
| `WIRED_LOGIN_TIMEOUT_MS` | `15000` | Login handshake timeout. |
| `WIRED_TRANSFER_IDLE_TIMEOUT_MS` | `60000` | Transfer idle timeout. |
| `WIRED_DEBUG` | `0` | Verbose connection/runtime logging. |

TLS behavior:

- Normal bot connections verify certificates against the configured CA,
  fingerprint pin, or system trust store. `WIRED_TLS_INSECURE=1` is an explicit
  opt-out.
- `bun run fingerprint` performs an unverified handshake only to read the
  certificate SHA-256 and never sends credentials. In Docker it retries a
  loopback `localhost`/`127.0.0.1` URL via `host.docker.internal` with a note.
- If no pin/CA/insecure is configured, startup probes the server and logs
  `TLS fingerprint not configured` with a copyable `set` value, or logs a warning
  explaining why the certificate could not be read. The bot still connects with
  normal TLS verification.

## Bot identity and write gates

| Variable | Default | Purpose |
| --- | --- | --- |
| `BOT_NICK` | `WIRED_NICK`, then `WIRED_USERNAME` | Display nick used for `@nick` matching and sent on login. `BOT_NICK`/`BOT_STATUS` take precedence over `WIRED_NICK`/`WIRED_STATUS`. Must not contain control characters. |
| `BOT_STATUS` | `wired-bot` | Status shown on Wired (falls back to `WIRED_STATUS` if `BOT_STATUS` is not set). Must not contain control characters. |
| `WIRED_NICK` | `WIRED_USERNAME` | Fallback nick if `BOT_NICK` is unset. |
| `WIRED_STATUS` | `wired-mcp` | Fallback status if `BOT_STATUS` is unset. |
| `BOT_ICON_PATH` | — | Optional avatar image path (relative to working directory). Must be a non-empty regular file of at most 180,000 bytes. The Docker image ships no avatar; mount a file and point this at it if desired. |
| `WIRED_ALLOW_WRITE` | `0` | `1` enables Wired writes (chat, board, edits, reactions, picture uploads, stream-demo, run). |
| `BOT_ALLOW_WRITE` | — | Alternative name for the write gate; if set, takes precedence over `WIRED_ALLOW_WRITE`. |
| `BOT_ALLOW_NEWS` | `0` | `1` allows the admin `!bot news <text>` command (also needs `WIRED_ALLOW_WRITE=1`). |
| `BOT_DRY_RUN` | `0` (example sets `1`) | Default CLI mode when no mode argument is given: `1` selects `dry-run`; `0` selects `run` if writes are enabled, otherwise `observe`. |

Writes are off by default. Use `dry-run`/`observe` first, then enable writes
only when intended.

## Plugins and data

| Variable | Default | Purpose |
| --- | --- | --- |
| `BOT_PLUGINS` | `echo` | Comma-separated plugin names to load. Empty disables all plugins. Built-ins: `echo`, `help`, `dice`, `karma`, `reminder`, `memegen`, `tldr`. Admin runtime overrides are stored in SQLite and applied on restart. |
| `BOT_PLUGINS_DIR` | `./plugins` | Directory for external `.ts`/`.js` plugins and optional `.json` manifests. External plugins override built-ins with the same name. |
| `BOT_DATA_DIR` | `./data` | Base directory for persistent plugin data: `<dataDir>/plugins/<name>`. In Docker this is `/data`, persisted by the volume. |
| `BOT_COMMAND_PREFIX` | `!` | Plugin command prefix. Must be non-empty and contain no whitespace/control characters. |
| `BOT_PLUGIN_TIMEOUT_MS` | `10000` | Timeout for setup, handlers, disposal, and plugin actions (`0`-`600000`, `0` disables timeout). |
| `BOT_PLUGIN_LLM_MAX_CONCURRENT` | `2` | Maximum simultaneous plugin `ctx.llm.complete()` calls per plugin (`1`-`20`). |
| `BOT_PLUGIN_LLM_MAX_PER_MINUTE` | `12` | Maximum plugin `ctx.llm.complete()` calls per plugin per minute (`0`-`600`, `0` disables the per-minute limit). |
| `BOT_PLUGIN_ENTRIES_BUDGET` | `30` | `ctx.actions.readEntries()` requests per window across plugins (`1`-`1000`), separate from `BOT_ENTRIES_BUDGET`. |
| `BOT_STATE_DB` | `./state.db` | SQLite path. Non-`run` modes use `:memory:`. Docker sets `/data/state.db`. The state DB is created with mode `0600` where supported. |
| `BOT_ICON_PATH` | — | See identity section above. |

See [plugins.md](plugins.md) and [builtin-plugins.md](builtin-plugins.md).

## Streaming, budgets, and queues

| Variable | Default | Purpose |
| --- | --- | --- |
| `BOT_STREAM_CADENCE_MS` | `2400` | Minimum milliseconds between shared edits during streaming replies. |
| `BOT_WINDOW_MS` | `60000` | Sliding window for all budgets below. |
| `BOT_EDIT_BUDGET_PER_WINDOW` | `27` | Streaming edits allowed per window across all conversations. |
| `BOT_ENTRIES_BUDGET` | `50` | Entry-read requests allowed per window (reconciliation, tool calls, edit reconciliation). |
| `BOT_WRITE_BUDGET` | `8` | Board/topic writes, continuations, and plugin write actions per window. |
| `BOT_REACTION_BUDGET` | `27` | Acknowledgement/plugin reactions per window. |
| `BOT_QUEUE_MAX` | `25` | Maximum queued LLM triggers. Excess triggers are dropped with a warning. |
| `BOT_QUEUE_MAX_AGE_MS` | `300000` | Queued triggers older than 5 minutes are dropped before processing. |
| `BOT_USER_COOLDOWN_MS` | `30000` | Per-sender cooldown for the public chat (`c1`) and board/topic/news triggers. DMs are never cooled down. Overridable at runtime with `!bot cooldown`. |
| `BOT_PRIVATE_CHAT_COOLDOWN_MS` | same as `BOT_USER_COOLDOWN_MS` | Per-sender cooldown for private group chats (`cN`, `N > 1`). Overridable independently at runtime with `!bot cooldown private`. |
| `BOT_CONTEXT_MESSAGES` | `50` | Maximum stored messages per conversation and per prompt context. |
| `BOT_CONTEXT_MAX_BYTES` | `32000` | Maximum bytes of conversation history included in an LLM prompt. |

All numeric values are validated; invalid ranges abort startup with
`CONFIG_ERROR`.

## Triggers, admin, reactions, and news

| Variable | Default | Purpose |
| --- | --- | --- |
| `BOT_WAKE_PREFIXES` | `!bot` | Comma-separated trigger prefixes besides `@nick`. Empty means only `@nick` mentions/replies trigger. Bare words are not matched unless added explicitly. |
| `BOT_ADMIN_ALLOWLIST` | empty | Comma-separated Wired logins allowed to use admin commands and plugin `adminOnly` commands. Requires the Wired server `admin` flag as well. |
| `BOT_ADMIN_PREFIX` | `!bot` | Admin command prefix; handled in DM (and `status` in public chat) before normal triggers/plugins. |
| `BOT_ACK_REACTION` | `👀` | Reaction added to a triggering public/board entry before the reply. Set `off`, `none`, `0`, `false`, or empty to disable. |
| `BOT_NEWS_AUTHOR_COOLDOWN_MS` | `300000` | Minimum interval between LLM follow-ups to the same admin's news posts. |
| `BOT_NEWS_GLOBAL_COOLDOWN_MS` | `60000` | Minimum interval between any two news follow-ups. |

## Private chat auto-join

| Variable | Default | Purpose |
| --- | --- | --- |
| `BOT_AUTOJOIN` | `1` | `1` joins private chats when invited in `run` mode. `0` leaves invites unhandled. |
| `BOT_INVITE_COOLDOWN_MS` | `60000` | Per-inviter join cooldown. |
| `BOT_INVITE_MAX_PER_HOUR` | `10` | Rolling hourly join cap. |
| `BOT_MAX_JOINED_CHATS` | `20` | Existing joined private chats are evicted least-recently-active first when this cap is reached. |

Auto-join is logged in `dry-run` without sending `JOIN`. Errors Wired `500` or
`516` disable auto-join for the current connection.

## LLM endpoint and transport

| Variable | Default | Purpose |
| --- | --- | --- |
| `BOT_LLM_BASE_URL` | — (required for LLM modes) | OpenAI-compatible base URL (http/https). `/chat/completions` is appended unless already present. |
| `BOT_LLM_MODEL` | — | Model name for the default preset. |
| `BOT_LLM_API_KEY` | — | Bearer token for the endpoint. Optional if the endpoint does not require auth. |
| `BOT_LLM_API_KEY_FILE` | — | Read the API key from a file instead of env. |
| `BOT_LLM_DEFAULT_PRESET` | `default` | Preset selected unless an admin overrides it with `!bot model`. |
| `BOT_LLM_PRESETS` | — | JSON object mapping preset names to model strings or config objects. |
| `BOT_LLM_TIMEOUT_MS` | `90000` | Per-request timeout (`1000`-`3600000`). |
| `BOT_LLM_MAX_OUTPUT_TOKENS` | unset (example `2048`) | If set, sends `max_tokens` (`1`-`1,000,000`). |
| `BOT_LLM_TEMPERATURE` | unset | If set, sends `temperature`. |
| `BOT_LLM_STREAM` | `1` | Prefer SSE streaming; falls back to non-streaming on rejection/empty stream. |
| `BOT_LLM_TOOLS` | `1` | Offer read-only tools (`entries`, `news`, `boards`, `users`, `recent_messages`). |
| `BOT_LLM_MAX_TOOL_ROUNDS` | `3` | Tool iterations before a final no-tool answer (`0`-`20`). |
| `BOT_LLM_REASONING_EFFORT` | `low` if allowed, else first allowed | Effort level or `disabled` for the default preset. |
| `BOT_LLM_EFFORT_LEVELS` | `low,medium,high,xhigh` | Allowed effort levels for presets without an explicit `efforts` array. |
| `BOT_LLM_PROMPT_CACHE_KEY` | `wired-bot:{conversation}` | Prompt-cache key template sent as JSON `prompt_cache_key` and header `x-prompt-cache-key`. `{conversation}` is replaced per conversation. Set `off`, `none`, `0`, `false`, or empty to disable. |
| `BOT_SYSTEM_PROMPT` | Built-in safety/identity prompt | Optional system prompt override. Admin `persona` and `instruction` are appended as trusted operator sections. |

### Presets example

String presets inherit the base endpoint, API key, timeout, and default effort
levels:

```dotenv
BOT_LLM_BASE_URL=https://api.example.com/v1
BOT_LLM_MODEL=small-model
BOT_LLM_PRESETS={"fast":"tiny-model","smart":{"model":"large-model","temperature":0.2,"efforts":["low","medium","high"]}}
```

Preset object fields:

| Field | Meaning |
| --- | --- |
| `model` | Required model name. |
| `baseUrl` | Optional endpoint override (http/https). |
| `apiKey`, `apiKeyEnv`, `apiKeyFile` | Optional API key override: literal value, environment variable name, or readable file. Base values are inherited when omitted. |
| `temperature`, `maxOutputTokens`, `timeoutMs` | Optional numeric overrides. |
| `efforts` | Optional non-empty array overriding allowed reasoning effort levels for this preset. |

Preset names are lowered and must match `[a-z0-9][a-z0-9_-]{0,31}`. A model
preset is required for `run` and `dry-run --call-llm`; `observe`, `dry-run`,
`stream-demo`, `fingerprint`, and `plugins list` can run without LLM settings.

Plugins use the same configured presets and current effective preset/effort
through `ctx.llm`. They cannot pass URLs, keys, or model names; see
[plugin LLM interface](plugins.md#llm-interface) for isolation, limits, and
error behavior.

### Reasoning effort

- Explicit `BOT_LLM_REASONING_EFFORT` values are normalized; aliases
  `off/none/disabled/disable/false/0` become `disabled`. Invalid levels fail
  startup. The value must be allowed by the default preset.
- If the variable is omitted/empty, the bot picks `low` when allowed, otherwise
  the first allowed level.
- `muse-glimmer` model names (exact or `muse-glimmer-*`) use the profile
  `low, medium, high, xhigh` and cannot disable reasoning; `disabled` maps to
  the lowest level and logs a one-time warning.
- Other models default to `low, medium, high, xhigh`; `disabled` sends the
  disable fields `reasoning_effort: "none"`,
  `chat_template_kwargs: { enable_thinking: false, thinking: false }`,
  `enable_thinking: false`, `thinking: { type: "disabled" }`, and
  `reasoning: { enabled: false }`.
- Admin `!bot effort` and `!bot model` override these at runtime; incompatible
  effort values are reset when switching models.

### LLM transport and fallback

The adapter posts to `<baseUrl>/chat/completions` with an optional bearer token,
JSON messages, and optional prompt-cache key (body `prompt_cache_key` plus
header `x-prompt-cache-key`). For streaming it requests SSE and
`stream_options: { include_usage: true }`.

Fallback order when an endpoint returns HTTP `400`, `404`, `422`, or `501`:

1. Drop `stream_options` if it was added.
2. For generic `disabled` effort, drop the disable fields and retry with normal
   reasoning behavior.
3. Switch from streaming to a non-streaming JSON request.
4. Drop tool definitions, retry without tools, and remember that decision for
   that preset until restart.
5. If all attempts fail, throw the last HTTP error.

Network/timeout/invalid-stream failures also fall back from streaming to
non-streaming. An empty streaming response triggers a non-streaming retry.
Streaming SSE handles CRLF split across chunks. `reasoning_content`/`reasoning`
deltas are counted in metrics and not sent as visible text. Tool calls are
executed up to `BOT_LLM_MAX_TOOL_ROUNDS` before a final tool-free answer.

## Example configurations

### Minimal local `.env`

```dotenv
WIRED_SERVER_URL=wired://localhost:2000
WIRED_USERNAME=bot
WIRED_PASSWORD_FILE=./wired-password.txt
WIRED_TLS_FINGERPRINT=sha256:<64 hex chars>

BOT_NICK=Bot
BOT_STATUS=wired-bot
BOT_ADMIN_ALLOWLIST=your_login

BOT_LLM_BASE_URL=https://api.example.com/v1
BOT_LLM_MODEL=your-model
BOT_LLM_API_KEY_FILE=./llm-api-key.txt

WIRED_ALLOW_WRITE=0
BOT_DRY_RUN=1
```

### Docker/Compose `.env`

```dotenv
WIRED_SERVER_URL=host.docker.internal:2000
WIRED_USERNAME=bot
WIRED_PASSWORD_FILE=/run/secrets/wired-password
WIRED_TLS_FINGERPRINT=sha256:<64 hex chars>

BOT_NICK=Bot
BOT_ADMIN_ALLOWLIST=your_login
BOT_LLM_BASE_URL=https://api.example.com/v1
BOT_LLM_MODEL=your-model
BOT_LLM_API_KEY_FILE=/run/secrets/llm-api-key

BOT_STATE_DB=/data/state.db
BOT_DATA_DIR=/data
WIRED_ALLOW_WRITE=1
BOT_DRY_RUN=0
```

Mount secret files into the container or use environment variables supported
by your orchestrator. See [deployment.md](deployment.md) for Docker volume and
plugin-mount details.

### Prompt cache and reasoning example

```dotenv
BOT_LLM_REASONING_EFFORT=low
BOT_LLM_PROMPT_CACHE_KEY=wired-bot:{conversation}
BOT_LLM_TOOLS=1
BOT_LLM_STREAM=1
```

Set `BOT_LLM_PROMPT_CACHE_KEY=` to disable cache key headers/body fields. Set
`BOT_LLM_STREAM=0` to use non-streaming requests only. Set `BOT_LLM_TOOLS=0` to
disable read-only tool calls.
