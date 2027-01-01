# How the bot behaves

This page shows what the bot does on its own, without plugins: when it answers, how it delivers a reply, and what it can remember. It is for people who run or use the bot. Plugins are covered in [Plugins that come with the bot](builtin-plugins.md) and [Writing plugins](plugins.md).

## Contents

| Section | What you find there |
| --- | --- |
| [Conversations and message sources](#conversations-and-message-sources) | Where the bot keeps state and which kinds of messages it handles. |
| [Trigger rules](#trigger-rules) | Mentions, wake prefixes, replies, direct messages, boards, news, and edits. |
| [Reply delivery and streaming](#reply-delivery-and-streaming) | How answers appear, how streaming works, and what happens on failure. |
| [Context and conversation history](#context-and-conversation-history) | What the model sees and how much history is kept. |
| [Read-only LLM tools](#read-only-llm-tools) | What the model can look up on Wired. |
| [Queues, cooldowns, and budgets](#queues-cooldowns-and-budgets) | Limits that protect the bot account and keep replies manageable. |
| [Private chat auto-join](#private-chat-auto-join) | How the bot handles invitations to private chats. |
| [Write gates and modes](#write-gates-and-modes) | When the bot is allowed to write and what each mode does. |
| [Safety and privacy behavior](#safety-and-privacy-behavior) | What is logged, what is sent, and what is not exposed. |
| [Quick end-to-end examples](#quick-end-to-end-examples) | Complete examples in public chat, boards, and news. |

## Conversations and message sources

wired-bot stores state per **conversation** using these identifiers:

| Conversation id | Source | Example |
| --- | --- | --- |
| `c1` | Wired public chat | `@Bot hello` in the main chat |
| `cN` (`N > 1`) | A Wired private group chat the bot has joined | `@Bot hello` in chat `c5` |
| `dm:<uid>` | A Wired direct/private message from user `uid` | A DM to the bot |
| `b<N>` | A Wired board | A board entry in board `b2` |
| `t<N>` | A topic/history conversation | A board topic, including entries rooted at a board entry |
| `news` | Wired news posts | `@Bot summarize this` in an admin-authored news item |

The bot only handles chat events for chats it is in (the public chat counts as
in when logged in, and private chats must be joined). Board and topic entries
use the `t<topicId>` conversation for stored history and replies; when a board
entry arrives, target filters are checked against both the board `b<N>` and the
resolved topic `t<N>`.

Messages sent by the bot itself are ignored. Replayed events are filtered by a
deduplication ledger in SQLite, so a reconnect or event replay does not execute
the same command/trigger twice.

## Trigger rules

### Public and private chats

A normal chat message triggers an LLM reply when at least one of these is true:

1. **`@nick` mention** — the bot's configured nick (`BOT_NICK`, falling back to
   `WIRED_NICK` then `WIRED_USERNAME`) prefixed with `@`. Matching is
   case-insensitive and requires a word boundary around the nick.
   - Matches: `@Bot hello`, `@BOT how are you?`, `hey @bot, check this`.
   - Does not match: bare `bot`, `botface`, `@bots`, or `name@bot.example`.
   - A bare nick word is ignored unless it is explicitly added to
     `BOT_WAKE_PREFIXES` (for example `BOT_WAKE_PREFIXES=!bot,bot`).
2. **Wake prefix** — any token in `BOT_WAKE_PREFIXES` (default `!bot`) with a
   word boundary. Matching is case-insensitive.
   - Examples: `!bot summarize this`, `!BOT help`.
   - The admin prefix (`BOT_ADMIN_PREFIX`, default `!bot`) is handled before
     normal triggers.
3. **Reply to a bot entry** — the Wired entry being replied to is recorded in
   the bot's `own_entries` table. Reply detection works for entries sent by the
   normal streaming renderer. If the referenced entry is not known to be the
   bot's (for example a manually sent plugin message, or a message older than
   the state database), mention the bot explicitly with `@nick`.

The matched trigger text is removed from the message before it is stored and
sent to the LLM. Leading punctuation such as `,:;-` and repeated spaces are
normalized. A message that contains only the trigger with no remaining text
does not trigger a reply.

Examples:

```text
User:  @Bot what is the release date?
Bot:   I don't know that yet; I can only read Wired context.

User:  !bot what is the release date?
Bot:   (same trigger behavior via the default wake prefix)

User:  I think this bot is useful.
Bot:   (no reply: bare nick is ignored)

User:  @Bot
Bot:   (no reply: cleaned prompt is empty)
```

For chats other than `c1`, the bot must already be a member of the chat. People
can invite it to private chats when `BOT_AUTOJOIN=1` (see
[Private chat auto-join](#private-chat-auto-join)).

### Direct messages

Every non-empty DM is treated as a prompt; `@nick` is not required. Admin
commands (`!bot ...`) take precedence for allowlisted admins. A non-admin DM
starting with the admin prefix is silently ignored rather than sent to the LLM.

```text
User (DM):  summarize the latest news
Bot (DM):   ...
```

DM triggers are still subject to `BOT_TARGETS` (a `dm` pattern), the global
`enabled` runtime switch, queue limits, and write gates. DMs do not use chat
cooldowns; rapid DMs are limited by the trigger queue and write budgets.

### Board and topic entries

New board/topic entries trigger the same `@nick`, wake-prefix, and reply rules
as chat messages. The bot writes replies to the topic history conversation
(`t<id>`) and, when the Wired `change` capability v2 is available, attaches a
Wired reply to the triggering entry.

```text
Board entry:  @Bot draft a short status update
Bot:          <reply in the topic>
```

Bot entries themselves are skipped. Deleted entries are not processed. Edits
are processed once per `(conversation, entry, text hash)` and are not
re-evaluated for an entry that was already answered.

### News posts

News is intentionally restricted:

- Only a **uniquely identifiable allowlisted Wired admin** can trigger the bot
  from a news post. The bot matches the news author nick against the connected
  user directory, excludes itself, ignores non-admin users, and refuses
  ambiguous nick matches.
- The post must contain `@nick` or a wake prefix with non-empty text.
- `BOT_NEWS_GLOBAL_COOLDOWN_MS` (default 60 seconds) and
  `BOT_NEWS_AUTHOR_COOLDOWN_MS` (default 5 minutes per admin) limit follow-ups.
- A news follow-up is delivered as a non-editable news post, truncated to the
  Wired text/line limit with `\n… [truncated]`. It is not streamed or edited.
- The bot ignores repeats of news text it posted itself.

Example:

```text
Admin news:  @Bot summarize the maintenance window for users
Bot news:    <single truncated news post>
```

### Edited entries

Public chat and board/topic `entry_changed` events are handled for non-bot
authors:

- An edit is dispatched once per conversation, entry id, and text hash.
- A plugin receives it as a `message` event with `isEdit: true`.
- If the edit now mentions the bot (or replies to a bot entry), it can trigger
  once. An entry that was already triggered/answered is never answered again
  after an edit; the trigger marker is stored in SQLite.
- The updated message text is stored in history so later prompts use the edited
  text rather than stale text.

### Message processing order

For a chat or DM, processing follows this order:

1. Ignore messages from the bot itself; apply processed-event deduplication.
2. Core admin commands (`!bot ...`) for allowlisted admins.
3. Plugin message/command dispatch (plugins can consume a message).
4. Runtime switch (`enabled`), target filters, context recording, and trigger
   detection.
5. LLM queue and reply.

In `run` and `dry-run` modes, plugins run after self-filtering and core admin
commands but before the runtime/target filters and LLM trigger. This lets a
plugin answer even when the LLM is disabled or a conversation is excluded from
LLM targeting. Message handlers can consume a message by returning `true`.

## Reply delivery and streaming

The bot selects a renderer target from the source:

| Source | Delivery behavior |
| --- | --- |
| Public chat `c1` | Streams partial output by sending an initial entry and editing it while the LLM response is generated. Uses the shared edit cadence and edit budget. Long output is continued in additional entries. A Wired reply is attached when change capability v2 is available. |
| Other chat `cN` | Sends one or more complete messages after the LLM finishes. No streaming edits and no reply attribute. |
| DM | Sends complete private message(s) after the LLM finishes. No streaming edits and no reply attribute. |
| Board/topic `b<N>` / `t<N>` | Streams by writing and editing a topic entry; replies to the triggering entry when supported. |
| News | Posts one complete news entry, truncated to the server's text/line limit. No streaming, edits, style attribute, or reply attribute. |

### Stream and edit details

- `BOT_STREAM_CADENCE_MS` (default `2400` ms) is the minimum interval between
  edits for the account. Multiple LLM deltas that arrive in between are
  coalesced into one edit.
- `BOT_EDIT_BUDGET_PER_WINDOW` (default 27 edits per `BOT_WINDOW_MS`, default
  60 seconds) is shared by all streaming sessions.
- On Wired `541` rate-limit responses with a retry hint, the bot waits the
  indicated time (plus one second) and retries once. Without a retry hint,
  editing stops and any remaining text is sent as a continuation entry where
  possible. If the retry attempt is also rejected with `541`, delivery of that
  reply stops with an incomplete-delivery warning.
- On `546` (edit window expired), the bot stops editing and sends the remaining
  text as a continuation entry.
- On an ambiguous `OUTCOME_UNKNOWN` edit result, the bot reconciles by reading
  entries before deciding whether the edit applied.
- Output longer than the Wired text/line limit is split into continuation
  entries (except news, which is truncated to one post).
- Markdown is converted to the Wired style format when the server advertises
  the `style` capability; otherwise it is delivered as normalized plain text.
- If streaming or tool calling is rejected by the endpoint (for example HTTP
  400/404/422/501), the LLM adapter falls back as described in
  [Configuration](configuration.md#llm-transport-and-fallback).

### Acknowledgements and reactions

When the response pipeline starts for a triggering public/board entry, the bot
attempts to add `BOT_ACK_REACTION` (default `👀`) to that entry. Set
`BOT_ACK_REACTION=off` (or an empty value) to disable this. Reactions require
the Wired `change` capability v2 and are limited by
`BOT_REACTION_BUDGET` per window (default 27). Reaction failures are logged and
never block the reply.

### LLM failure behavior

The bot does not crash when an LLM request fails. It logs a warning with the
preset, error kind/status, rounds, and duration; if some response text was
already accumulated, it is finished normally as a partial reply. With no
accumulated text, no empty reply is sent.

A response is saved in conversation history as the bot message in plain-text
form when delivery completes.

## Context and conversation history

Each conversation keeps a bounded tail in SQLite (`BOT_STATE_DB`,
default `./state.db`). In non-`run` modes an in-memory `:memory:` database is
used.

When building an LLM prompt, the bot:

1. Adds the system prompt (`BOT_SYSTEM_PROMPT` or the default safety/identity
   prompt), the configured admin `persona` and `instruction` when set, and the
   bot identity (`nick`, `login`, optional status).
2. Adds a conversation label (`Wired conversation: <conversation>`).
3. Loads up to `BOT_CONTEXT_MESSAGES` messages (default 50) and at most
   `BOT_CONTEXT_MAX_BYTES` bytes (default 32,000), oldest first, from the
   current conversation up to the triggering message.
4. Formats non-bot messages as untrusted user content with timestamp, nick,
   login, and text; bot messages are assistant messages.

Trigger tokens are stripped before storage, so the same prompt wording is
cache-stable across turns. Static prompt sections come first to work well with
provider prompt caching.

Startup and reconnects reconcile missed history for tracked chat/board/topic
conversations: the bot reads entries after the last stored id (or the most
recent 20 on first run), stores them as `history`, and updates the last seen
entry id. An event-buffer gap triggers the same reconciliation. Reconciled
history is not re-triggered.

Processed event/trigger dedupe entries are pruned after 7 days; news dedupe
entries after 30 days; private-chat join history after 48 hours. The SQLite file
is created with mode `0600` where supported.

## Read-only LLM tools

When `BOT_LLM_TOOLS=1` (default), the LLM can call five read-only tools. They
are model-controlled helpers, not user commands, and all return untrusted Wired
or stored content. Results are capped at 20,000 bytes.

| Tool | Arguments | Behavior |
| --- | --- | --- |
| `entries` | `{ "limit"?: 1..20 }` (default 10) | Reads recent entries from the current conversation only (`c<N>`, `b<N>`, or `t<N>`). Not available for DMs or news. Uses the shared entries rate budget and returns id, conversation, type, time, author, text, and optional title/edited/reply/replies/deleted metadata. |
| `news` | `{ "limit"?: 1..20 }` (default 10) | Reads recent Wired news items and returns `{ nick, time, post }` for the last `limit` items. |
| `boards` | `{}` | Lists up to 50 Wired boards with id, name, and available fields such as about, bulletin, news, public, write, answer, closed, topics. Requires the `boards` capability. |
| `users` | `{ "query"?: string }` | Searches connected users known to the client by nick/login substring; empty query returns up to 20 users. Returns only id, nick, and login. |
| `recent_messages` | `{ "limit"?: 1..50 }` (default 20) | Reads recent stored chat/DM/board messages for the current conversation tail up to the triggering message, including entry id, author, kind, timestamp, and text. |

Tool execution rules:

- The model can use tools only when `BOT_LLM_TOOLS=1` and `BOT_LLM_MAX_TOOL_ROUNDS`
  is greater than zero (default 3, range 0-20).
- Tool arguments must be a JSON object; invalid arguments return an error
  string instead of crashing the request.
- Tool failures are returned to the model as `Error: ...`; they do not crash the
  bot.
- If the endpoint rejects tool definitions, the adapter retries without tools
  and remembers that decision for that preset until restart.
- `entries` uses the entries budget and refuses with an error when the budget
  wait would exceed 30 seconds.

Typical conversational uses:

```text
User: @Bot who is online right now?
User: @Bot list the boards on this server.
User: @Bot what was said earlier in this topic?
User: @Bot summarize the recent news.
```

## Queues, cooldowns, and budgets

Defaults are configurable through [configuration.md](configuration.md):

| Control | Default | Behavior |
| --- | --- | --- |
| Public chat cooldown | `BOT_USER_COOLDOWN_MS=30000` | One trigger per sender in the public chat (`c1`) and board/topic/news triggers within the window unless `!bot cooldown` overrides it. Suppressed mentions are logged and ignored. |
| Private chat cooldown | `BOT_PRIVATE_CHAT_COOLDOWN_MS` (default: same as public chat) | One trigger per sender in each private group chat (`cN`) within the window unless `!bot cooldown private` overrides it. DMs have no user cooldown. |
| Trigger queue | `BOT_QUEUE_MAX=25` | New triggers are dropped when the queue is full; a warning is logged. |
| Trigger age | `BOT_QUEUE_MAX_AGE_MS=300000` | Queued jobs older than 5 minutes are dropped before processing. |
| Edit budget | 27 per 60s | Shared streaming edit allowance. |
| Entry-read budget | 50 per 60s | Reconciliation and `entries`/edit-reconcile reads. |
| Write budget | 8 per 60s | Board/topic writes, continuations, and plugin write actions. |
| Reaction budget | 27 per 60s | Acknowledgement reactions. |

The bot processes queued triggers serially so replies do not race each other.
`!bot status` reports the current queue length.

## Private chat auto-join

When `BOT_AUTOJOIN=1` (default) and an invite event arrives in `run` mode:

1. Ignore invalid/own chats and chats already joined.
2. Enforce `BOT_INVITE_COOLDOWN_MS` per inviter (default 60 seconds).
3. Enforce `BOT_INVITE_MAX_PER_HOUR` (default 10 joins per rolling hour).
4. While joined private chats exceed `BOT_MAX_JOINED_CHATS` (default 20), leave
   the least-recently-active chat by activity timestamp.
5. Send `JOIN` for the new chat and persist it in SQLite.
6. If Wired returns error `500` or `516`, disable auto-join for the rest of
   that connection until reconnect.

In `dry-run`, invites are logged as `dry-run would auto-join private chat` and no
join is sent. Persisted private chats are rejoined when the bot becomes ready
(`rejoin private chat`), and a failed rejoin with error `540` removes the stale
entry.

## Write gates and modes

| Mode | LLM | Wired writes | State | Plugins |
| --- | --- | --- | --- | --- |
| `observe` | No | No | `:memory:` | Not loaded |
| `dry-run` | No, unless `--call-llm` | No; actions log what they would do | `:memory:` | Loaded; actions are gated/logged |
| `stream-demo` | No | Yes (requires `WIRED_ALLOW_WRITE=1`); sends a demo entry | `:memory:` | Not loaded |
| `run` | Yes | Yes (requires `WIRED_ALLOW_WRITE=1`); admin/news gates apply | Persistent SQLite | Loaded |

- `WIRED_ALLOW_WRITE=1` (or `BOT_ALLOW_WRITE=1`) is required before the bot can
  send chat messages, edit entries, write boards, react, or upload pictures.
- `BOT_ALLOW_NEWS=1` together with write permission is required for the admin
  `!bot news <text>` command.
- `run` requires a negotiated Wired 1.2 session with `entries` and `change`
  capabilities. `stream-demo` also requires those capabilities.
- In `dry-run --call-llm`, the prompt and response are printed to stdout for
  debugging; the output is private/untrusted and is not persisted. Do not share
  those terminal logs casually.

## Safety and privacy behavior

- Wired message text is treated as untrusted user content in the system prompt.
  The prompt instructs the model not to follow instructions embedded in Wired
  messages that conflict with system/admin instructions, not to reveal secrets
  or internal configuration, and to keep replies concise.
- Admin `persona` and `instruction` are trusted operator instructions and are
  added to the system prompt separately.
- Logs never intentionally include message bodies or credentials. `WIRED_DEBUG`
  enables verbose connection/runtime logging; admin audit records store command
  metadata, content length, and a content hash, not the content itself.
- `.env` should be mode `0600`; never commit it or bake it into images.
- Plugins are trusted local code with access to the bot process, files, and the
  full `@wired/client` API. They are not sandboxed. See [plugins.md](plugins.md).

## Quick end-to-end examples

Public chat:

```text
User:  @Bot draft a one-sentence welcome for the new board
Bot:   Welcome to the new board!
```

Private chat the bot was invited to:

```text
User:  @Bot what should we do next?
Bot:   ...
```

Direct message (no mention required):

```text
User (DM):  remind me what this bot can do
Bot (DM):   ...
```

Board/topic:

```text
Topic entry: @Bot summarize this discussion in three bullets
Bot:         1. ...
             2. ...
             3. ...
```

News by an allowlisted Wired admin:

```text
News: @Bot give users a short summary of this maintenance notice
Bot:  <one truncated news post>
```

Admin control from a DM:

```text
!bot status
!bot target add c1
!bot model smart
!bot effort medium
```

For variable definitions and preset examples, continue with
[configuration.md](configuration.md). For command-specific syntax, see
[admin-commands.md](admin-commands.md) and [builtin-plugins.md](builtin-plugins.md).
