# wired-bot documentation

Detailed operator and user documentation for wired-bot. The repository
[README](../README.md) is a short overview and quick start; use these pages for
full behavior, examples, and configuration.

## Guides

| Document | What it covers |
| --- | --- |
| [Built-in functions](builtin-functions.md) | Message sources, trigger rules, replies and streaming, context/history, read-only tools, reactions, auto-join, cooldowns, budgets, safety, and state. |
| [Admin commands](admin-commands.md) | Every `!bot` command with syntax, examples, responses, permissions, persistence, and audit behavior. |
| [Built-in plugins](builtin-plugins.md) | Full usage and examples for `echo`, `help`, `dice`, `karma`, `reminder`, and `memegen`. |
| [Plugins](plugins.md) | Plugin module API, events, actions, pictures, management, external/local plugin loading, and tests. |
| [Configuration](configuration.md) | Every environment variable, defaults, LLM presets/reasoning effort/prompt caching, TLS settings, and example configs. |
| [CLI](cli.md) | CLI modes (`observe`, `dry-run`, `stream-demo`, `run`, `fingerprint`, `plugins`), options, and troubleshooting. |
| [Deployment](deployment.md) | Docker/Compose first install, TLS pin bootstrap, volumes, local builds, avatars, and plugin persistence. |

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

## Related files

- [`.env.example`](../.env.example) — copy to `.env` and fill in local values.
- [`README.md`](../README.md) — project overview and quick start.
- `compose*.yaml` — Docker Compose examples.
- `src/` — implementation; `test/` — offline tests and optional live smoke test.
