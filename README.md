# wired-bot

A chat bot for [Wired](https://github.com/docmeth02/wired-mcp) servers, written in TypeScript and run with Bun. It connects as a Wired 1.2 client, listens for messages addressed to it, and replies through an OpenAI-compatible LLM endpoint.

## What it does

- Connects to public chat, boards/topics, private chats, private messages, and news.
- Responds when addressed by nick, `@nick`, a wake prefix (for example `!bot`), or a reply to one of its messages. Matching is case-insensitive.
- Streams replies using Wired `EDIT` commands with a shared per-account cadence, coalesced updates, and `541` retry handling.
- Supports OpenAI-compatible streaming chat completions, tool calling, prompt-cache keys, and configurable reasoning effort.
- Keeps conversation context, deduplication state, cooldowns, audit metadata, and settings in SQLite.
- Includes optional read-only tools for looking up users, boards, news, entries, and earlier messages.
- Provides allowlisted Wired-admin controls through DM commands (`!bot status`, `!bot enable`, `!bot effort`, and more).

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

GitHub Actions runs typecheck/tests and builds a multi-architecture image (`linux/amd64`, `linux/arm64`). Pushes to `main`, version tags, and manual runs publish to GHCR:

```sh
docker pull ghcr.io/docmeth02/wired-bot:latest
```

Pull requests build the image without pushing it.

## Triggers and admin

- Shared spaces: nick, `@nick`, wake prefix, or reply to the bot; edited messages are re-evaluated once but already-answered entries are not answered twice.
- DMs: always answered unless the sender is a verified admin using the control prefix.
- News: admin-authored news mentions can produce a single follow-up within cooldown limits.
- Admin commands are available only to allowlisted users who also have Wired admin rights (`!bot status`, `!bot targets ...`, `!bot model ...`, `!bot effort ...`, `!bot say ...`, `!bot news ...`).

## Project layout

```
src/            Bot runtime, LLM adapter, renderer, policy, state, CLI
test/           Offline unit/mock tests (optional local live test)
vendor/         Vendored @wired/client for standalone builds
Dockerfile      Multi-stage container image
compose*.yaml   Docker Compose setup (published image + local build overlay)
.github/        GitHub Actions test and Docker build workflow
```

`vendor/wired-client` is a vendored copy of the shared `@wired/client` package from `wired-mcp`, included so this repository and its Docker builds are self-contained.
