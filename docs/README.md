# wired-bot documentation

This page helps you find the full wired-bot documentation in the repository. The project website has its own overview of all guides; this page stays for people reading the repository.

## Guides

| Document | What you find there |
| --- | --- |
| [First steps with the bot](first-steps.md) | Set up the bot on a Wired Classic Server with Docker, try it safely, and send the first messages. |
| [How the bot behaves](builtin-functions.md) | Message sources, triggers, replies and streaming, context/history, read-only tools, reactions, auto-join, cooldowns, budgets, safety, and state. |
| [Admin commands](admin-commands.md) | Every `!bot` command with syntax, examples, responses, permissions, persistence, and audit behavior. |
| [Plugins that come with the bot](builtin-plugins.md) | How to use the seven bundled plugins and their commands. |
| [Writing plugins](plugins.md) | Plugin API, events, actions, pictures, management, external/local plugin loading, and tests. |
| [Configuration](configuration.md) | Every environment variable, defaults, LLM presets/reasoning effort/prompt caching, TLS settings, and example configs. |
| [Running the bot from the command line](cli.md) | CLI modes (`observe`, `dry-run`, `stream-demo`, `run`, `fingerprint`, `plugins`), options, and troubleshooting. |
| [Running the bot with Docker](deployment.md) | Published image, updates, volumes and backups, local builds, avatars, plugins, and troubleshooting. |

## Quick examples

```text
@Bot what is the status of the build?
!echo hello world
!roll 2d6+3
!calc (10 + 5) * 2
:cat:
!remind 2h check the deployment
!meme drake top text;bottom text
```

Admin examples are sent in a Wired direct message from an allowlisted account
with the Wired `admin` flag:

```text
!bot status
!bot model smart
!bot effort medium
!bot target add c1
!bot plugins info dice
```

## For developers

GitHub Actions runs on every push and pull request:

1. typecheck and test (`bun install --frozen-lockfile`, `bun run typecheck`, `bun test`), and
2. a multi-architecture Docker build/push (`linux/amd64`, `linux/arm64`).

Pushes to `main`, version tags, and manual workflow runs publish to GHCR; pull requests build the image without pushing.

## Related files

- [`.env.example`](../.env.example) — copy to `.env` and fill in local values.
- [`README.md`](../README.md) — project overview and quick start.
- `compose*.yaml` — Docker Compose examples.
- `src/` — implementation; `test/` — offline tests and optional live smoke test.
