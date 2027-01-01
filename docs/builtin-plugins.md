# Plugins that come with the bot

This page shows how to use the seven plugins that come with wired-bot. You can paste the examples into chat, direct messages, or boards; each section explains the commands and what they store. If you write plugins yourself, see [Writing plugins](plugins.md).

## Contents

| Section | What you find there |
| --- | --- |
| [`echo`](#echo) | Repeat text with `!echo`. |
| [`help`](#help) | List commands and show help for one command or plugin. |
| [`dice`](#dice) | Roll dice with `!roll` and calculate with `!calc`. |
| [`karma`](#karma) | Give or remove points with `name++` / `name--`. |
| [`reminder`](#reminder) | Set, list, and cancel reminders. |
| [`memegen`](#memegen) | Create and post a meme with `!meme`. |
| [`tldr`](#tldr) | Summarize text or chat since your last message with the bot's configured LLM. |
| [Enabling the built-ins](#enabling-the-built-ins) | Choose which plugins load and manage them from chat. |

All plugin commands are case-insensitive and are consumed before the LLM
trigger. They work in public chat, private chats, DMs, and board/topic entries
unless noted. A matched command never reaches the LLM.

## `echo`

Minimal command plugin.

```text
!echo hello world
Bot: hello world

!echo
Bot: Usage: !echo <text>
```

It replies with the text following the command (the argument string as parsed
by the command handler). It has no state, no admin requirement, and no write
side effects of its own beyond the plugin reply action.

## `help`

Lists loaded plugin commands or shows details for one command or plugin.

```text
!help
Bot: Plugin commands:
     - !echo — Echo the supplied text
     - !help — List plugin commands or show help for one command or plugin.
     - !roll — Roll dice, e.g. !roll 2d6+3.
     - !calc — Evaluate an arithmetic expression, e.g. !calc 2*(3+4).
     - !remind — Create, list, or cancel persistent reminders.
     ...
     Loaded plugins: echo, help, dice, karma, reminder, memegen, tldr
```

Look up a command or plugin:

```text
!help roll
Bot: !roll
     Roll dice, e.g. !roll 2d6+3.
     Plugin: dice

!help dice
Bot: dice 1.0.0 — Rolls dice (2d6+3) and evaluates safe arithmetic expressions.
     Commands: !calc, !roll

!help unknown
Bot: Unknown command or plugin: unknown. Use !help.
```

- Command lookup strips a leading `!` or `/`, so `!help !roll` works too.
- The full list is capped at 40 commands; longer lists tell you to use
  `!help <command>`.
- If no plugin commands are loaded, replies `No plugin commands are loaded.`
- The configured `BOT_COMMAND_PREFIX` is used in output.

## `dice`

Safe arithmetic and dice roller using a recursive-descent parser. It never uses
`eval`.

### `!roll <dice expression>`

```text
!roll 2d6+3
Bot: 🎲 2d6+3 = 12 (rolled: 4, 5)
```

- Dice notation: `XdY`; `d6` means `1d6`.
- Dice count: 1-100 per term; sides: 1-1000.
- Supports multiple dice terms, decimal/integer numbers, `+ - * / %`, unary
  `+`/`-`, and parentheses.
- Modulo `%` is JavaScript remainder; division by zero is rejected.
- Expression length is capped at 200 characters.
- Output shows the expression, result (up to 6 decimal places), and rolls
  (rolls over 100 are elided in output, though the count limit is 100 per term).
- Requires at least one dice term; otherwise:
  `No dice found. Use XdY notation like 2d6+3, or try !calc.`

```text
!roll 1d20+5
Bot: 🎲 1d20+5 = 17 (rolled: 12)
!roll d6
Bot: 🎲 d6 = 4 (rolled: 4)
```

### `!calc <expression>`

```text
!calc 2*(3+4)
Bot: 2*(3+4) = 14

!calc (10 + 5) % 4
Bot: (10 + 5) % 4 = 3

!calc 1/0
Bot: Invalid expression: Division by zero
```

`!calc` rejects dice (`Dice are only allowed with !roll`). Errors return
`Invalid expression: <message>`. Empty input returns a usage line.

## `karma`

Tracks per-name karma using passive message listeners and JSON storage.

### Passive votes

A standalone message of the form `name++`, `name--`, `@name++`, or `@name--`
changes karma and consumes the message:

```text
Alice: bob++
Bot:   bob: 1

Alice: bob++
Bot:   bob: 2

Alice: @bob--
Bot:   bob: 1
```

Rules:

- Names are normalized to lowercase and limited to 1-64 characters from
  `[a-z0-9_.-]`.
- The whole trimmed message must match `<optional @><name><spaces>++|--`.
- Self-votes are rejected and consume the message:

  ```text
  bob: bob++
  Bot: You cannot change your own karma.
  ```

- Edits and news posts are ignored by the passive listener.
- The vote is consumed (`true`), so it does not trigger the LLM on public/board
  messages.
- Scores are persisted atomically in `<ctx.dataDir>/karma.json` (for Docker,
  `/data/plugins/karma/karma.json`).

### `!karma [name]`, `!karma top`, `!karma`, `!karma reset <name>`

```text
!karma bob
Bot: bob: 1

!karma
Bot: Karma:
     1. bob: 1
     2. carol: 4

!karma top
Bot: Karma:
     1. carol: 4
     2. bob: 1
```

- `!karma` and `!karma top` show up to 10 entries sorted by score descending,
  then name ascending.
- Unknown names return `<name>: 0`.
- With no recorded scores: `No karma yet. Use name++ or name--.`

`!karma reset <name>` requires a Wired admin in `BOT_ADMIN_ALLOWLIST`:

```text
!karma reset bob      (admin)
Bot: Karma reset for bob.

!karma reset bob      (non-admin)
Bot: You do not have permission to reset karma.
```

Usage text: `Usage: !karma [top] | !karma <name> | !karma reset <name>`.

## `reminder`

Creates persistent reminders and delivers them back to the original chat, DM,
or board/topic.

### Creating

```text
!remind 2h check the deployment
Bot: Reminder set (a1b2c3d4) for 2h from now.

!remind 1d2h30m review the release
Bot: Reminder set (e5f60718) for 1d 2h from now.
```

- Duration syntax is concatenated days/hours/minutes/seconds:
  `(\d+)d`, `(\d+)h`, `(\d+)m`, `(\d+)s`, any subset in that order.
- Minimum duration is 1 second; maximum is 30 days.
- Duration examples: `30s`, `15m`, `2h`, `1d`, `1d6h30m`, `1h30s`.
- Text is required after the duration and is limited to 1,000 bytes.
- A user can have at most 20 upcoming reminders.
- Reminders are supported from chats, DMs, and boards; news posts are rejected
  with `Reminders are not supported on news posts.`
- Ids are 8 hex characters and shown in the confirmation.
- Persisted atomically in `<ctx.dataDir>/reminders.json` (Docker:
  `/data/plugins/reminder/reminders.json`).

Invalid examples:

```text
!remind 2h
Bot: Usage: !remind <duration> <text>

!remind 2x check
Bot: Invalid duration. Use forms like 30m, 2h, 1d (max 30d).
```

### Listing and cancelling

```text
!remind list
!reminders
Bot: Upcoming reminders:
     - a1b2c3d4 in 1h 59m: check the deployment

!remind cancel a1b2
Bot: Reminder a1b2c3d4 cancelled.

!remind cancel
Bot: Usage: !remind cancel <id>
```

- Lists show only your own reminders, sorted by due time.
- `cancel` accepts a unique id prefix; an ambiguous prefix returns
  `Multiple reminders match; use a longer id.`
- With none: `No upcoming reminders.`
- With no match: `Reminder not found.`
- `!remind help` and a bare `!remind` show usage:
  `Usage: !remind <duration> <text> | !remind list | !remind cancel <id>`

### Delivery and retry

At the due time the plugin delivers:

```text
⏰ Reminder: <text>
```

- A chat reminder uses `sendChat` to the original chat.
- A DM reminder uses `sendPrivate` to the original user.
- A board/topic reminder uses `writeBoard` to the stored conversation.
- Delivery requires `WIRED_ALLOW_WRITE=1` in `run` mode; failures are logged and
  retried after 30 seconds.
- Timers are re-armed from persisted reminders on restart and cleared by
  `ctx.onDispose` on shutdown.

## `memegen`

Generates a meme via `api.memegen.link` and posts it as a Wired picture.

### Usage

```text
!meme <template> <top text>;<bottom text>
```

Examples:

```text
!meme drake boring idea;actual idea
!meme distracted focus on task;look at a duck
!meme help
Bot: Usage: !meme <template> <top text>;<bottom text>
```

- Template: 1-64 characters from `[a-z0-9_-]` (normalized lowercase).
- Both top and bottom text are required after splitting on the first `;`.
- Each line is limited to 200 characters; input is URL-encoded with spaces
  represented as `_`.
- The generated URL is:

  ```text
  https://api.memegen.link/images/<template>/<top>/<bottom>.png
  ```

### Network and safety

- Uses HTTPS with no redirects, an 8-second fetch timeout, an 8 MiB response
  size cap, and `Content-Type` validation when provided.
- Accepts PNG, JPEG, GIF, or WebP by magic bytes; other formats are rejected.
- Uploads the returned image as a Wired picture and posts it with
  `ctx.actions.reply(event, "", { pictures: [...] })`.
- Requires the Wired `pictures` capability and `WIRED_ALLOW_WRITE=1` in `run`
  mode.
- In `dry-run`, it does **not** fetch or upload. It logs
  `dry-run would fetch meme` and replies:
  `Dry-run: would post a meme using template "<template>".`
- Fetch failures reply `Could not fetch meme: <reason>`, including HTTP errors
  and timeouts. Posting failures reply `Could not post meme: <reason>` where
  writes are available.

Examples of validation errors:

```text
!meme
Bot: Usage: !meme <template> <top text>;<bottom text>

!meme drake only one side
Bot: Usage: !meme <template> <top text>;<bottom text>

!meme drake ;bottom
Bot: Usage: !meme <template> <top text>;<bottom text>

!meme bad/template top;bottom
Bot: Invalid meme request: Template must contain only letters, digits, underscores, or hyphens
```

## `tldr`

Summarizes supplied text or the chat since your last message using the bot's
configured LLM through the isolated plugin interface (`ctx.llm`). It is not a
conversation: the request includes no bot chat history, system prompt, tools, or
prompt cache key. The model call runs in the background so the bot event loop is
not blocked.

### Usage

```text
!tldr <text>
!tldr
```

Examples:

```text
!tldr The deployment is ready. All checks passed and the new version is live.
Bot: TL;DR:
     - Deployment succeeded and checks passed.
     - The new version is live.

!tldr
Bot: TL;DR:
     - Alice asked when the release ships.
     - Bob said the build is ready and the website update follows today.

!tldr
Bot: I couldn't find your last chat message, so this summarizes recent chat.
     TL;DR:
     - ...
```

- `!tldr <text>` summarizes the supplied text.
- `!tldr` in a public or private **chat** (`c<n>`) summarizes messages from that
  sender's last tracked chat message up to the command, using `ctx.llm` and
  `ctx.actions.readEntries`.
- The plugin passively tracks each sender's latest chat entry per conversation
  in `<ctx.dataDir>/tldr-state.json` (Docker:
  `/data/plugins/tldr/tldr-state.json`) using `ctx.observe("message")`.
  Ordinary chat updates the marker; commands themselves do not. After a
  successful chat summary, the marker advances to the summarizing command so
  the next `!tldr` covers newer messages; empty or failed summaries leave it
  unchanged. If no marker exists yet, it scans up to 100 recent entries for the
  sender's previous message; if none is found, it summarizes up to the last 20
  entries with a note.
- Context summaries read at most 3 pages / 200 messages and cap the transcript
  at 12 KiB. Current command entries, the bot's own entries, deleted entries,
  and entries after the triggering command are excluded. If the transcript is
  truncated, the reply says `TL;DR (latest messages):`.
- Context summaries are available in chat conversations (`c<n>`). Other sources
  with no explicit text return a usage line; `!tldr <text>` still works wherever
  a reply is possible.
- Context summaries require Wired entry ids on chat messages (standard Wired 1.2
  chat events provide them).
- The reply starts with `TL;DR:` followed by the model's summary, formatted
  through `ctx.formatMarkdown`.
- It uses the bot's current effective preset and effort (`!bot model` and
  `!bot effort`), caps output at 512 tokens, and sends no tools or history.
- Explicit text is limited by the plugin LLM request cap (64 KiB UTF-8 including
  the prompt framing). Longer text receives a short "text is too long or
  invalid" reply.
- In `dry-run`, no model request is sent. It logs
  `dry-run would call plugin LLM` and replies
  `Dry-run: would summarize <n> bytes with the configured LLM.` or
  `Dry-run: would summarize chat history since your last message with the configured LLM.`
  (the reply is itself suppressed by the dry-run write gate).
- A model timeout, busy/rate limit, empty response, or configuration error is
  reported with a short user-facing message; the plugin logs only the safe error
  kind, and the bot logs metadata without text content.
- A sender is limited to one summary per conversation every 30 seconds; a
  too-soon call replies with the remaining wait time.
- Replies require `WIRED_ALLOW_WRITE=1` in `run` mode. The plugin stores no
  message bodies; only per-sender marker entry IDs are persisted.

The plugin calls `ctx.llm.complete()` with an `AbortController` tracked in
`ctx.onDispose`, so plugin shutdown cancels an in-flight summary. See
[Writing plugins](plugins.md#llm-interface) for the full LLM interface,
limits, errors, and background-work guidance. Context reads use
`BOT_PLUGIN_ENTRIES_BUDGET` (default 30 per window).

## Enabling the built-ins

`.env.example` enables all seven:

```dotenv
BOT_PLUGINS=echo,help,dice,karma,reminder,memegen,tldr
```

Enable a subset:

```dotenv
BOT_PLUGINS=echo,help,dice
```

Disable all plugin loading:

```dotenv
BOT_PLUGINS=
```

Or configure the list at runtime from an admin DM (restart required):

```text
!bot plugins list
!bot plugins enable karma
!bot plugins disable memegen
!bot plugins reset
```

Validate built-ins without connecting to Wired:

```sh
bun run plugins validate echo
bun run plugins validate dice
```

See [plugins.md](plugins.md#built-in-plugins) for the plugin implementation
context and [admin-commands.md](admin-commands.md#plugin-management) for the
admin command details.
