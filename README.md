# wired-bot

A chat bot for [Wired](https://github.com/docmeth02/wired-mcp) servers, written in TypeScript and run with Bun. It connects as a Wired 1.2 client, listens for messages addressed to it, and replies through an OpenAI-compatible LLM endpoint.

## What it does

- Connects to public chat, boards/topics, private chats, private messages, and news.
- Responds when addressed by `@nick`, a wake prefix (for example `!bot`), or a reply to one of its messages. Matching is case-insensitive; bare nick words are ignored.
- Streams replies using Wired `EDIT` commands with a shared per-account cadence, coalesced updates, and `541` retry handling.
- Supports OpenAI-compatible streaming chat completions, tool calling, prompt-cache keys, and configurable reasoning effort.
- Keeps conversation context, deduplication state, cooldowns, audit metadata, and settings in SQLite.
- Includes optional read-only tools for looking up users, boards, news, entries, and earlier messages.
- Provides allowlisted Wired-admin controls through DM commands (`!bot status`, `!bot enable`, `!bot effort`, `!bot plugins`, and more).
- Loads built-in and local plugins: plugins can listen to any chat/event, register commands, use the full `@wired/client` API (including picture uploads), and be managed through admin commands or a CLI validator.

Wired writes are **off by default**. Set `WIRED_ALLOW_WRITE=1` only when you want the bot to participate; use `dry-run` or `observe` first.

## Requirements

- Bun 1.4+ (local development and Docker images use Bun 1.4.4)
- A Wired server with Wired 1.2 `entries` and `change` capabilities
- An OpenAI-compatible LLM endpoint (API key optional if your endpoint does not require one)

## Local quick start

```sh
bun install
cp .env.example .env
chmod 600 .env
# Fill in Wired connection details and BOT_LLM_BASE_URL / BOT_LLM_MODEL.
bun run src/cli.ts dry-run
bun run src/cli.ts run
```

Useful modes and commands:

```sh
bun run src/cli.ts observe
bun run src/cli.ts dry-run --call-llm
bun run src/cli.ts stream-demo --text "hello from wired-bot" --cleanup
bun run typecheck
bun test
```

See `.env.example` for all configuration variables. Secrets belong only in `.env` (mode `0600`); never commit `.env` files.

Key settings include:

- Wired: `WIRED_SERVER_URL`, `WIRED_USERNAME`, `WIRED_PASSWORD`/`WIRED_PASSWORD_FILE`, `WIRED_TLS_FINGERPRINT`
- Identity: `BOT_NICK`, `BOT_STATUS`, optional `BOT_ICON_PATH`
- Write gates: `WIRED_ALLOW_WRITE=1`, `BOT_ALLOW_NEWS=1`
- LLM: `BOT_LLM_BASE_URL`, `BOT_LLM_MODEL`, optional `BOT_LLM_API_KEY`, presets via `BOT_LLM_PRESETS`
- Reasoning effort: `BOT_LLM_REASONING_EFFORT` (default `low`), `BOT_LLM_EFFORT_LEVELS`
- Prompt cache key: `BOT_LLM_PROMPT_CACHE_KEY` (default `wired-bot:{conversation}`)
- Admin: `BOT_ADMIN_ALLOWLIST` (requires both an allowlisted login and the Wired `admin` flag)

## Docker

The published image is built by GitHub Actions and hosted on GHCR:

```text
ghcr.io/docmeth02/wired-bot:latest
```

### First install (Docker / Compose)

1. Set `WIRED_SERVER_URL` in `.env` to an address **reachable from inside the container**:

   ```text
   # Docker Desktop, Wired running on the host:
   WIRED_SERVER_URL=host.docker.internal:2000
   # Wired running as another Compose service: use its service name and port
   # Remote Wired server: use its hostname or IP and port
   ```

   Do **not** use `localhost` for a containerized bot: inside the container, `localhost` is the container itself. The log line `server":"localhost:2000"` confirms this mistake. As a convenience, inside Docker the bot retries a loopback host through `host.docker.internal` and logs a warning; setting `WIRED_SERVER_URL` explicitly is still recommended.

2. Fill in the Wired credentials and LLM settings in `.env`, then get the server certificate fingerprint with the one-shot probe (it does not send credentials or start the bot):

   ```sh
   cp .env.example .env
   chmod 600 .env
   docker compose pull
   docker compose run --rm wired-bot bun run src/cli.ts fingerprint
   ```

   The command prints exactly the line to add to `.env`:

   ```text
   WIRED_TLS_FINGERPRINT=sha256:<64 hex chars>
   ```

   If the probe fails, the error names the server host/port and prints a hint. Check `WIRED_SERVER_URL` and that the Wired server is reachable from the container.

3. Add the printed line to `.env`, then start the bot:

   ```sh
   docker compose up -d
   docker compose logs -f wired-bot
   ```

   You should see `starting`, then `connected`, `reconciled conversation`, and `connection ready`.

Alternative: leave `WIRED_TLS_FINGERPRINT` empty and start the bot once. If the server is reachable, the startup log includes `TLS fingerprint not configured` with `fingerprint` and a copyable `set` value:

```json
{"server":"host.docker.internal:2000","fingerprint":"sha256:...","set":"WIRED_TLS_FINGERPRINT=sha256:...","hint":"Add this line to .env and restart the bot."}
```

Inside Docker, a loopback `WIRED_SERVER_URL` is automatically retried via `host.docker.internal` (Compose maps it), with a warning showing the corrected server address. Copy the `set` line into `.env`, update `WIRED_SERVER_URL` to the reachable host, and restart. If the probe cannot reach the server at all, the log explains why. The bot still verifies TLS normally; `WIRED_TLS_FINGERPRINT` is a pin, not a bypass. If your server uses a publicly trusted certificate or you configure `WIRED_TLS_CA`, the fingerprint is optional.

For a plain `docker run` probe against Docker Desktop:

```sh
docker run --rm --env-file .env \
  -e WIRED_SERVER_URL=host.docker.internal:2000 \
  ghcr.io/docmeth02/wired-bot:latest bun run src/cli.ts fingerprint
```

With Compose, run the bot from the published image:

```sh
docker compose pull
docker compose up -d
docker compose logs -f wired-bot
```

Build and test locally instead:

```sh
docker build -t wired-bot:local .
docker run --rm --env-file .env \
  -e BOT_STATE_DB=/data/state.db \
  -v wired-bot-data:/data \
  wired-bot:local
```

Local source build through Compose:

```sh
docker compose -f compose.yaml -f compose.build.yaml up -d --build
```

Local (non-Docker) probe:

```sh
bun run fingerprint
```

### Avatar image

The image ships with **no avatar**. To use a custom avatar, set `BOT_ICON_PATH` in `.env` to a path inside the container and mount your file there. With the optional overlay (mounts `./bot.png` at `/app/bot.png`):

```sh
docker compose -f compose.yaml -f compose.icon.yaml pull
docker compose -f compose.yaml -f compose.icon.yaml up -d
```

For a plain `docker run`, mount it explicitly, for example `-v "$PWD/your-icon.png:/app/icon.png:ro"` with `BOT_ICON_PATH=/app/icon.png`.

The image runs as the non-root `bun` user, stores state in `/data/state.db`, and uses a persistent volume. Pass configuration through environment variables or `--env-file .env`. The container does not bake in any secrets or `.env`.

Local plugins are not baked into the image. Compose mounts `./plugins` read-only at `/app/plugins`; plugin data goes under `/data/plugins/<name>` on the persistent volume. Set `BOT_PLUGINS=echo,imagebot` in `.env` to enable a mounted plugin named `plugins/imagebot.ts`, or use `!bot plugins enable imagebot` in an admin DM for the next restart.

GitHub Actions runs typecheck/tests and builds a multi-architecture image (`linux/amd64`, `linux/arm64`). Pushes to `main`, version tags, and manual runs publish to GHCR:

```sh
docker pull ghcr.io/docmeth02/wired-bot:latest
```

Pull requests build the image without pushing it.

## Plugins

Plugins are trusted local code loaded at startup from `BOT_PLUGINS` (comma-separated names; default `echo`). Built-in plugins live in `src/plugins/`; external plugins are `<BOT_PLUGINS_DIR>/<name>.ts` (or `.js`), default `./plugins`, and take precedence over built-ins of the same name. Missing or invalid plugins abort startup instead of being silently ignored. Set `BOT_PLUGINS=` (empty) to disable plugins. See [docs/plugins.md](docs/plugins.md) for the full author and operator reference.

### Built-in plugins

The image includes these built-ins. Enable them with `BOT_PLUGINS=echo,help,dice,karma,reminder,memegen` or manage them as described below:

| Plugin | Commands / triggers | What it demonstrates |
| --- | --- | --- |
| `echo` | `!echo <text>` | Minimal command/reply plugin. |
| `help` | `!help`, `!help <command-or-plugin>` | Plugin metadata and command registry. |
| `dice` | `!roll 2d6+3`, `!calc 2*(3+4)` | Safe expression parser, no `eval`. |
| `karma` | `name++`, `name--`, `!karma [name]`, `!karma top`, `!karma reset <name>` (admin) | Passive message listener and JSON persistence. |
| `reminder` | `!remind 2h <text>`, `!reminders`, `!remind cancel <id>` | Timers, persistence, and cleanup. |
| `memegen` | `!meme <template> <top>;<bottom>` | HTTPS image fetch and Wired picture upload. |

Plugin commands work in public chat, private chats, DMs, and board/topic entries. A matched plugin command is consumed and does not trigger the LLM.

### Plugin management

List and validate installed plugins without connecting to Wired:

```sh
bun run plugins list
bun run plugins validate dice
```

Allowlisted Wired admins can manage plugins by DM:

```text
!bot plugins
!bot plugins info memegen
!bot plugins enable karma
!bot plugins disable echo
!bot plugins reset
```

Plugin enable/disable changes persist as a runtime override and apply after a restart. See [docs/plugins.md](docs/plugins.md) for full plugin author and operator documentation.

A plugin module default-exports an object:

```ts
import type { BotPlugin } from "../src/plugin.ts";

export default {
  name: "ping",
  version: "1.0.0",
  setup(ctx) {
    ctx.command("ping", async (_invocation, event) => {
      await ctx.actions.reply(event, "pong");
    });
    ctx.on("message", async (event) => {
      if (event.text.includes("hello")) {
        await ctx.actions.reply(event, "hi!");
        return true; // consume: skip remaining plugins and the LLM trigger
      }
    });
  },
} satisfies BotPlugin;
```

Plugin context:

- `ctx.client`: the full `WiredClient` from `@wired/client`, exposing every Wired feature (messages, boards, edits, reactions, entries, profiles, settings, picture upload/download, transfers, `fence(...)`, users/chats state, etc.). Plugins are trusted code; direct client calls bypass action gates.
- `ctx.actions`: gated convenience wrappers for `sendChat`, `sendPrivate`, `writeBoard`, `reply`, `editEntry`, `deleteEntry`, `react`, `uploadPicture`, and `downloadPicture`. They sanitize text and enforce `mode`/`WIRED_ALLOW_WRITE`; dry-run logs instead of writing.
- `ctx.on("message")`: normalized messages from public chats, private chats, DMs, and boards/topics, including edits and action (`/me`) events. Returns `true` to consume.
- `ctx.on("entryRemoved" | "connection" | "raw")`: deleted entries, connection state, and every raw `HubEvent` from the client.
- `ctx.command(name, handler, { adminOnly?, description? })`: registers `!name` (prefix from `BOT_COMMAND_PREFIX`, default `!`). `!name` is case-insensitive; `adminOnly` requires a Wired admin in `BOT_ADMIN_ALLOWLIST` with the server `admin` flag.
- `ctx.isAdmin(sender)`, `ctx.dataDir` (`<BOT_DATA_DIR>/plugins/<name>`), `ctx.logger`, `ctx.mode` (`run` or `dry-run`), `ctx.commandPrefix`, `ctx.listCommands()`, `ctx.listPlugins()`, and `ctx.onDispose(fn)`.

Message handlers run after self-filtering and core admin commands, before runtime/target filters and the LLM trigger, so plugins can listen to any chat even when the bot's LLM is disabled. Plugin errors are logged per plugin and do not crash the bot or the event loop; `BOT_PLUGIN_TIMEOUT_MS` (default 10000, `0` disables) bounds each handler.

### Pictures in plugins

`ctx.actions.reply(event, text, { pictures })` accepts `{ name, data: Buffer }` items. Each picture is uploaded with `client.attachPicture(name, data)` first (requires the Wired `pictures` capability and `WIRED_ALLOW_WRITE=1`), then sent in one message with the Wired `pictures` attribute. Multiple pictures are joined in one message; `ME` actions cannot carry pictures; text may be empty only when pictures are present. Uploads are skipped in dry-run. Incoming messages expose `event.pictures` (`PictureInfo[]`), and `ctx.actions.downloadPicture(id)` calls `client.getPicture(id)`. Wired picture ids are short-lived, so plugins should store image bytes or files and upload again for each post. See [docs/plugins.md](docs/plugins.md#pictures) for details and examples.

### Local plugin example (excluded from git/Docker)

A personal plugin can live in `plugins/` (ignored by git and Docker builds; `data/` is ignored too). For example, a local `plugins/imagebot.ts` can keep `images.json` plus `images/` under `ctx.dataDir` (persisted at `/data/plugins/imagebot` in Docker), listen for `:name:` markers with `ctx.on("message")`, and expose `!imgadd`, `!imgremove`, `!imglist`, and `!imghelp` via `ctx.command`. Markers upload stored bytes through `ctx.actions.reply(event, "", { pictures })`. Enable it with `BOT_PLUGINS=echo,imagebot`.

## Triggers and admin

- Shared spaces: `@nick`, wake prefix, or reply to the bot; edited messages are re-evaluated once but already-answered entries are not answered twice. Bare nick words are ignored unless added explicitly to `BOT_WAKE_PREFIXES`.
- DMs: always answered unless the sender is a verified admin using the control prefix.
- News: admin-authored news mentions can produce a single follow-up within cooldown limits.
- Admin commands are available only to allowlisted users who also have Wired admin rights (`!bot status`, `!bot targets ...`, `!bot model ...`, `!bot effort ...`, `!bot say ...`, `!bot news ...`, `!bot plugins ...`).

## Project layout

```
src/            Bot runtime, LLM adapter, renderer, policy, state, CLI, plugin host
src/plugins/    Built-in plugins (echo, help, dice, karma, reminder, memegen)
test/           Offline unit/mock tests (optional local live test)
docs/           Plugin author and operator documentation
plugins/        Local/external plugins, ignored by git and Docker (created by user)
vendor/         Vendored @wired/client for standalone builds
Dockerfile      Multi-stage container image
 compose*.yaml   Docker Compose setup (published image, local build overlay, optional icon, plugin mount)
.github/        GitHub Actions test and Docker build workflow
```

`vendor/wired-client` is a vendored copy of the shared `@wired/client` package from `wired-mcp`, included so this repository and its Docker builds are self-contained.
