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

Use it with Compose (pull the latest image):

```sh
cp .env.example .env
chmod 600 .env
# Edit .env. Inside a container, "localhost" is the container itself:
# point WIRED_SERVER_URL at host.docker.internal (Docker Desktop) or your Wired host.
docker compose pull
docker compose up -d
docker compose logs -f wired-bot
```

Or run the published image directly:

```sh
docker run --rm --env-file .env \
  -e BOT_STATE_DB=/data/state.db \
  -v wired-bot-data:/data \
  ghcr.io/docmeth02/wired-bot:latest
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

The image ships with no avatar image. To use a custom avatar, set `BOT_ICON_PATH` in `.env` to a path inside the container and mount your file there. With the optional overlay (mounts `./bot.png` at `/app/bot.png`):

```sh
docker compose -f compose.yaml -f compose.icon.yaml pull
docker compose -f compose.yaml -f compose.icon.yaml up -d
```

For a plain `docker run`, mount it explicitly, for example: `-v "$PWD/your-icon.png:/app/icon.png:ro"` with `BOT_ICON_PATH=/app/icon.png`.

### First connect and TLS fingerprint

If `WIRED_TLS_FINGERPRINT` is unset and no CA is configured, the bot logs the server certificate fingerprint at startup and still verifies TLS normally:

```text
TLS fingerprint is not set; server certificate sha256 {... "set":"WIRED_TLS_FINGERPRINT=sha256:..."}
```

Copy that value into `.env` and restart. You can also probe the fingerprint without starting the bot or sending credentials:

```sh
bun run fingerprint
# Docker / Compose:
docker run --rm --env-file .env ghcr.io/docmeth02/wired-bot:latest bun run src/cli.ts fingerprint
docker compose run --rm wired-bot bun run src/cli.ts fingerprint
# with the icon overlay:
docker compose -f compose.yaml -f compose.icon.yaml run --rm wired-bot bun run src/cli.ts fingerprint
```

The probe only performs a TLS handshake to read the certificate; actual bot connections still enforce certificate verification or pinning.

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
