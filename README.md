# wired-bot

A chat bot for [Wired](https://github.com/docmeth02/wired-mcp) servers, written in TypeScript and run with Bun. It connects as a Wired 1.2 client, answers messages addressed to it through an OpenAI-compatible LLM, and supports read-only tools, streaming replies, admin controls, and plugins.

Wired writes are **off by default**. Set `WIRED_ALLOW_WRITE=1` only when you want the bot to participate; use `dry-run` or `observe` first.

## Features

- Public chat, private chats, DMs, boards/topics, and admin-authored news.
- `@nick`, wake-prefix (`!bot`), and reply triggers; edited entries and history reconciliation.
- Streaming replies via Wired edits, continuations, reactions, cooldowns, and rate budgets.
- OpenAI-compatible chat completions with streaming, tool calls, prompt-cache keys, presets, and reasoning effort.
- SQLite state for conversation context, dedupe, own entries, admin settings, and audit metadata.
- Read-only LLM tools for entries, news, boards, users, and recent messages.
- Allowlisted Wired-admin controls via DM (`!bot ...`).
- Built-in and local plugins, including picture posting and management commands.

## Requirements

- Bun 1.4+ (local development and Docker images use Bun 1.4.4)
- A Wired 1.2 server with `entries` and `change` capabilities
- An OpenAI-compatible LLM endpoint (API key optional for endpoints that do not require one)

## Quick start

If you run a Wired Classic Server, follow [First steps with the bot](docs/first-steps.md). It takes you from a fresh server to the bot answering in chat with Docker, including the certificate fingerprint and a dry run.

For local development with Bun:

```sh
bun install
cp .env.example .env
chmod 600 .env
# Fill in Wired credentials and BOT_LLM_BASE_URL / BOT_LLM_MODEL.
bun run fingerprint
# Add the printed WIRED_TLS_FINGERPRINT=... line to .env.
bun run src/cli.ts dry-run
bun run src/cli.ts run
```

Useful commands:

```sh
bun run src/cli.ts observe
bun run src/cli.ts dry-run --call-llm
bun run src/cli.ts stream-demo --text "hello from wired-bot" --cleanup
bun run typecheck
bun test
bun run plugins list
bun run plugins validate echo
```

## Documentation

The README is intentionally a short overview. Full documentation lives in [`docs/`](docs/README.md):

| Document | Contents |
| --- | --- |
| [First steps with the bot](docs/first-steps.md) | Docker setup, certificate fingerprint, a safe dry run, the first run, and the first admin commands. |
| [How the bot behaves](docs/builtin-functions.md) | Triggers, reply delivery, streaming, context, read-only tools, auto-join, limits, safety, and state. |
| [Admin commands](docs/admin-commands.md) | Every `!bot` command with syntax, examples, responses, and audit behavior. |
| [Plugins that come with the bot](docs/builtin-plugins.md) | How to use `echo`, `help`, `dice`, `karma`, `reminder`, `memegen`, and `tldr` (including chat catch-up summaries). |
| [Writing plugins](docs/plugins.md) | Plugin API, events, actions, pictures, management, local plugins, and tests for plugin authors. |
| [Configuration](docs/configuration.md) | All environment variables, presets, reasoning effort, prompt caching, TLS settings, and examples. |
| [Running the bot from the command line](docs/cli.md) | Modes (`observe`, `dry-run`, `stream-demo`, `run`, `fingerprint`, `plugins`), options, and troubleshooting. |
| [Running the bot with Docker](docs/deployment.md) | Updates, volumes and backups, local builds, avatars, plugins, and troubleshooting. |

## Plugins

Plugins are trusted local code loaded at startup from `BOT_PLUGINS` (comma-separated; config fallback `echo`; `.env.example` enables the built-in demos `echo,help,dice,karma,reminder,memegen,tldr`). External plugins live in `BOT_PLUGINS_DIR` (default `./plugins`) and take precedence over built-ins of the same name. A missing or invalid enabled plugin aborts startup. Plugins can access the bot's configured LLM through the isolated `ctx.llm` interface and read scoped conversation entries through `ctx.actions.readEntries`.

Admin plugin management is available in DM:

```text
!bot plugins
!bot plugins info dice
!bot plugins enable karma
!bot plugins disable echo
!bot plugins reset
```

Plugin data is stored under `<BOT_DATA_DIR>/plugins/<name>`. Local plugins and data are excluded by `.gitignore` and `.dockerignore`; see [Writing plugins](docs/plugins.md) and [Running the bot with Docker](docs/deployment.md).

## Project layout

```text
src/            Bot runtime, LLM adapter, renderer, policy, state, CLI, plugin host
src/plugins/    Built-in plugins (echo, help, dice, karma, reminder, memegen, tldr)
test/           Offline unit/mock tests (optional local live test)
docs/           Detailed documentation
plugins/        Local/external plugins, ignored by git and Docker
vendor/         Vendored @wired/client for standalone builds
Dockerfile      Multi-stage container image
compose*.yaml   Compose setup (published image, local build, optional icon)
.github/        GitHub Actions test and Docker build workflow
```

`vendor/wired-client` is a vendored copy of the shared `@wired/client` package from `wired-mcp`, included so this repository and its Docker builds are self-contained.
