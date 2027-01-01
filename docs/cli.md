# Running the bot from the command line

This page shows how to start wired-bot in each mode, both with Bun and inside Docker, and what its exit codes mean. If you are setting up the bot for the first time, start with [First steps with the bot](first-steps.md).

## Contents

| Section | What you find there |
| --- | --- |
| [Usage](#usage) | Command line syntax and options. |
| [Modes](#modes) | What `observe`, `dry-run`, `stream-demo`, `run`, `fingerprint`, and `plugins` do. |
| [Docker CLI examples](#docker-cli-examples) | Commands to run inside a container. |
| [Logs and exit status](#logs-and-exit-status) | What logs contain and what exit codes mean. |
| [Typical local workflow](#typical-local-workflow) | A sequence from first start to running the bot. |

The bot is started with Bun:

```sh
bun run src/cli.ts [mode] [options]
```

Package script shortcuts:

```sh
bun run typecheck
bun test
bun run fingerprint
bun run plugins
```

[`package.json`](../package.json) defines `fingerprint` as
`bun run src/cli.ts fingerprint` and `plugins` as
`bun run src/cli.ts plugins`. The `stream-demo` script also exists; pass a mode
explicitly for the normal run/dry-run/observe modes.

## Usage

```text
Usage: bun run src/cli.ts [mode] [options]

Modes:
  observe        Connect read-only, log event metadata (no message bodies)
  dry-run        Run trigger/context assembly; no LLM calls or Wired writes unless --call-llm
  stream-demo    Send a bounded demo entry using the streaming renderer (needs WIRED_ALLOW_WRITE=1)
  run            Run the bot with LLM replies and admin controls (needs WIRED_ALLOW_WRITE=1)
  fingerprint    Print the server TLS certificate SHA-256 fingerprint and exit (no credentials sent)
  plugins        Manage plugins without connecting: "plugins list" or "plugins validate <name>"

Options:
  --call-llm     In dry-run mode only: call the LLM and print prompt/response to the terminal
  --text <text>  Text for stream-demo
  --cleanup      stream-demo: delete the demo entry afterwards
  -h, --help     Show this help
```

If no mode is given, the default is:

1. `dry-run` when `BOT_DRY_RUN=1` is set;
2. otherwise `run` when writes are enabled (`WIRED_ALLOW_WRITE=1`/`BOT_ALLOW_WRITE=1`);
3. otherwise `observe`.

Unknown modes/options and unexpected positional arguments exit with status 2.
Invalid configuration exits with status 1.

## Modes

### `observe`

```sh
bun run src/cli.ts observe
```

- Connects to Wired read-only and logs event metadata (`type`, and optional
  chat/user/id fields) without message bodies.
- No LLM, no triggers, no writes, no SQLite file (uses `:memory:`).
- Plugins are not loaded in `observe`.
- Useful for checking connectivity/capabilities before enabling replies.

### `dry-run`

```sh
bun run src/cli.ts dry-run
bun run src/cli.ts dry-run --call-llm
```

- Runs trigger matching, context assembly, plugins, and admin command parsing
  without calling the LLM or writing to Wired.
- By default, triggers log `dry-run would call LLM` with metadata (conversation,
  target, preset, effort, prompt cache key, message count, prompt bytes, tools).
- Plugin and admin replies/writes log `dry-run ...` messages instead of calling
  Wired.
- `BOT_DRY_RUN=1` causes `dry-run` to be the default when no mode is supplied.
- With `--call-llm`, the bot calls the configured LLM, prints the full prompt
  messages and response to stdout between markers, and still performs no Wired
  writes. The output includes untrusted/private message content; do not share
  it casually.
- `--call-llm` is only valid with `dry-run` and requires a valid LLM
  configuration; otherwise startup exits with a usage/config error.

### `stream-demo`

```sh
bun run src/cli.ts stream-demo --text "hello from wired-bot" --cleanup
```

- Requires `WIRED_ALLOW_WRITE=1` and the Wired 1.2 `entries` + `change`
  capabilities.
- Connects, creates a streaming session targeting chat `c1`, sends the supplied
  text (or a default demo sentence) in small partial updates while accumulating
  a streaming reply, and prints a JSON result with the mode/entry id/chunk count.
- `--text <text>` sets the demo text; if omitted a default sentence is used.
- `--cleanup` deletes the demo entry afterwards when the renderer returned an
  entry id.
- No LLM is called and state is in-memory.
- The command exits non-zero if writes are disabled or required capabilities are
  missing.

### `run`

```sh
bun run src/cli.ts run
```

- Requires `WIRED_ALLOW_WRITE=1` (or `BOT_ALLOW_WRITE=1`) and a negotiated
  Wired 1.2 session with `entries` and `change` capabilities.
- Loads plugins, connects, reconciles history/private chats, processes admin
  commands and triggers, and uses the configured persistent SQLite state DB.
- LLM base URL/model (or a configured preset) is required.
- `SIGINT`/`SIGTERM` shut down the event loop, renderer, port, and plugins
  cleanly.

### `fingerprint`

```sh
bun run fingerprint
# or
bun run src/cli.ts fingerprint
```

- Reads `WIRED_SERVER_URL` and TLS-related config without sending credentials.
- Performs an unverified TLS handshake solely to read the peer certificate
  SHA-256.
- Prints exactly one line suitable for `.env` on stdout:

  ```text
  WIRED_TLS_FINGERPRINT=sha256:<64 hex chars>
  ```

- In a container with a loopback URL (`localhost`, `127.0.0.1`, `::1`), retries
  through `host.docker.internal` and prints a note to stderr with the reachable
  address; stdout remains copy-paste friendly.
- On failure, prints the server host/port and a hint to stderr and exits 1.
  It ignores icon/LLM/password config, so it works before the bot is otherwise
  configured.
- It does not modify `.env`; add the printed line manually and restart.

### `plugins`

```sh
bun run plugins list
bun run plugins validate <name>
```

- `plugins list` scans built-ins (`src/plugins/`) and `BOT_PLUGINS_DIR`, prints
  each plugin's status (`enabled`/`disabled`/`invalid`), source type
  (`builtin`/`external`), version, and description. It reads a runtime plugin
  override from the state database when present; otherwise it uses the
  deployment `BOT_PLUGINS` list.
- `plugins validate <name>` imports the module and validates its export and
  optional sidecar manifest, prints `OK <name> (...)`, and exits 0. It does not
  connect to Wired or run plugin `setup`.
- Missing/invalid plugins make `validate` exit 1; malformed plugin CLI usage
  exits 2.
- `loadBotConfig(..., { requireLlm: false })` is used, so these commands work
  without LLM settings.

Example:

```sh
$ bun run plugins list
echo	enabled	builtin 1.0.0	Replies with the text following !echo.
dice	enabled	builtin 1.0.0	Rolls dice (2d6+3) and evaluates safe arithmetic expressions.
imagebot	enabled	external 1.0.0	Local image library

$ bun run plugins validate dice
OK dice (builtin) 1.0.0 - Rolls dice (2d6+3) and evaluates safe arithmetic expressions.
```

## Docker CLI examples

Run a one-shot fingerprint probe against a published image:

```sh
docker run --rm --env-file .env \
  ghcr.io/docmeth02/wired-bot:latest bun run src/cli.ts fingerprint
```

Run it through Compose (uses the compose service environment/volumes):

```sh
docker compose run --rm wired-bot bun run src/cli.ts fingerprint
```

List plugins inside a running container:

```sh
docker compose exec -T wired-bot bun run src/cli.ts plugins list
```

Validate a local plugin inside a running container:

```sh
docker compose exec -T wired-bot bun run src/cli.ts plugins validate imagebot
```

## Logs and exit status

- `--help` prints usage and exits 0.
- Usage errors (unknown mode/option, missing `--text` value, unexpected
  argument) exit 2.
- Configuration errors (`CONFIG_ERROR`, missing required LLM settings for run),
  failed fingerprint probe, or runtime startup errors exit 1.
- The logger writes JSON lines with timestamp, level, component, message, and
  structured fields. Sensitive field names (passwords, tokens, API keys,
  prompts) are redacted; message bodies are not included in normal logs.
- `WIRED_DEBUG=1` enables verbose debug logging.

## Typical local workflow

```sh
cp .env.example .env
chmod 600 .env
# edit .env with Wired/LLM values
bun run fingerprint
# add WIRED_TLS_FINGERPRINT=... to .env

bun run src/cli.ts observe
bun run src/cli.ts dry-run
bun run src/cli.ts stream-demo --text "hello" --cleanup
bun run src/cli.ts run
```

Keep `WIRED_ALLOW_WRITE=0` and `BOT_DRY_RUN=1` while testing triggers and
plugins; enable writes and `run` deliberately.
