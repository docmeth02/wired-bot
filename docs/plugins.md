# Plugins

wired-bot loads plugins at startup. Plugins are trusted local code: they run in
the bot process, can access the filesystem and environment, and can use the full
`@wired/client` API. They are not sandboxed.

The built-in `echo` plugin is enabled by default and provides:

```text
!echo hello world
```

## Quick start

1. Create an external plugin file in `BOT_PLUGINS_DIR` (default `./plugins`),
   for example `plugins/ping.ts`:

   ```ts
   import type { BotPlugin } from "../src/plugin.ts";

   export default {
     name: "ping",
     version: "1.0.0",
     setup(ctx) {
       ctx.command("ping", async (_invocation, event) => {
         await ctx.actions.reply(event, "pong");
       });
     },
   } satisfies BotPlugin;
   ```

2. Enable it with `BOT_PLUGINS`:

   ```dotenv
   BOT_PLUGINS=echo,ping
   ```

3. Restart the bot and send `!ping` in public chat, a private chat, a DM, or a
   board/topic entry.

Set `BOT_PLUGINS=` (empty) to disable all plugins. A missing or invalid enabled
plugin aborts startup instead of being silently skipped.

### Module resolution and precedence

- Built-in plugin files live in `src/plugins/` (`.ts`).
- External plugins are loaded from `BOT_PLUGINS_DIR/<name>.ts` or
  `BOT_PLUGINS_DIR/<name>.js`.
- External plugins take precedence over built-ins of the same name, so a local
  `plugins/echo.ts` overrides the built-in `echo`.
- The exported plugin name must match the requested name in `BOT_PLUGINS`.
- Plugin names and command names must match `[a-z0-9][a-z0-9_-]{0,31}`.
- A module may default-export the plugin or export it as `plugin`.

## Plugin module contract

```ts
interface BotPlugin {
  name: string;
  version?: string;
  description?: string;
  setup(context: PluginContext): void | Promise<void>;
  dispose?(): void | Promise<void>;
}
```

`setup` runs once at startup before the bot connects. It registers commands and
event handlers. If `setup` throws, times out, or validates incorrectly, startup
fails. `dispose` is optional and runs in reverse plugin order during shutdown;
it is bounded by `BOT_PLUGIN_TIMEOUT_MS`. A failing or timed-out `dispose` is
logged and does not stop other plugins from disposing.

## Plugin context

`ctx` exposes:

| Member | Description |
| --- | --- |
| `ctx.client` | The full `@wired/client` `WiredClient`. Exposes every negotiated Wired feature, including messages, boards, edits, reactions, entries, profiles, settings, pictures, transfers, and `fence(...)`. |
| `ctx.actions` | Gated convenience actions. Enforces `mode`, `WIRED_ALLOW_WRITE`, text sanitization, and shared write/edit/reaction budgets. Prefer these for normal replies. |
| `ctx.logger` | Scoped logger (`debug`, `info`, `warn`, `error`). Values under sensitive keys such as `password`, `token`, `apikey`, and `prompt` are redacted by the bot logger. |
| `ctx.mode` | `run` or `dry-run`. Plugins are not loaded in `observe` mode. |
| `ctx.dataDir` | Persistent plugin directory: `<BOT_DATA_DIR>/plugins/<name>`. Created before `setup`. |
| `ctx.name` | Plugin name. |
| `ctx.isAdmin(sender)` | True only when `sender.admin === true` and `sender.login` is in `BOT_ADMIN_ALLOWLIST`. The `admin` flag comes from the Wired user's server account flag. |
| `ctx.on(kind, handler)` | Registers a normalized event or raw event handler. |
| `ctx.command(name, handler, options?)` | Registers a command such as `!name`. |

`ctx.client` is an explicit escape hatch: direct client calls bypass plugin
action gates and budgets. Plugins are trusted, so this is intentional; use
`ctx.actions` unless the feature is not covered.

## Events

### `message`

`ctx.on("message", (event) => ...)` receives normalized messages from every
supported conversation type. Return `true` to consume the message: remaining
plugins and the LLM trigger are skipped. Returning `false` or `undefined` lets
processing continue. Plugins run after self-filtering and core admin commands
(`!bot ...`), but before runtime/target LLM filters and triggers, so plugins can
still listen when the LLM is disabled or a conversation is excluded from AI
targeting.

`PluginMessageEvent` fields:

| Field | Description |
| --- | --- |
| `source` | `"chat"`, `"dm"`, `"board"`, or `"news"`. |
| `conversation` | Conversation id: `c<n>` for public/private chats, `dm:<uid>` for DMs, `t<id>` for board/topic history, or `news` for news posts. |
| `chatId` | Wired chat id for `chat` events. |
| `userId` | Sender uid for `dm` events. |
| `entryId` | Entry id when the source exposes one (chat, board, edited entries). |
| `replyEntryId` | Parent entry id when the message is a reply. |
| `sender` | `{ uid?, login?, nick, admin }`. `admin` reflects the Wired server flag, not the allowlist alone. |
| `text` | Message text as sent, including trigger text and markers. |
| `isEdit` | `true` for edited public/board entries. |
| `isAction` | `true` for chat `/me` action events. |
| `time` | Wired timestamp string (or a local ISO fallback). |
| `pictures` | Incoming `PictureInfo[]` parsed from the event or entry. |
| `raw` | The original `HubEvent` from `@wired/client`. |

Notes:

- Messages sent by the bot itself are filtered before plugin dispatch.
- Chat/DM events are deduplicated by the bot's processed-entry ledger, so
  replayed events after reconnect do not run handlers twice.
- Edited entries are dispatched once per `(conversation, entry, text hash)`.
  Editing a message into a command can therefore invoke that command once.
- Action (`/me`) events skip core admin and LLM handling but are dispatched to
  plugins with `isAction: true`.
- `news` events have no reply target; `ctx.actions.reply` throws for them. A
  plugin that wants to handle news should inspect `event.source` and use a
  suitable client/action method or return `false` to let the LLM path run.
- Board/topic events use the history conversation `t<id>` in
  `event.conversation`; `actions.reply` writes to that conversation.

### Other hooks

- `ctx.on("entryRemoved", (event) => ...)`: receives
  `{ conversation, entryId, replies?, last?, raw }` when an entry is deleted.
  Deletions delivered by both edit and removal events are deduplicated by the
  bot. Return values are ignored; all registered removal handlers run.
- `ctx.on("connection", (event) => ...)`: receives `{ state?, raw }` for
  connection state events. Return values are ignored.
- `ctx.on("raw", (event) => ...)`: receives every raw `HubEvent` in run/dry-run
  mode before the bot's normal dispatch, including self messages and event
  types the bot otherwise ignores. Raw handlers cannot consume events and do not
  have bot-level deduplication; use it for advanced hooks and implement your own
  idempotency if needed.

Handlers run in registration order. Each handler is isolated: an exception or
timeout in one plugin is logged and does not stop later plugins or crash the
event loop.

## Commands

`ctx.command(name, handler, { adminOnly?, description? })` registers `!name`
using `BOT_COMMAND_PREFIX` (default `!`):

- Command names are case-insensitive: `!echo`, `!ECHO`, and `!Echo` match the
  same command.
- The command must be followed by whitespace or end-of-message.
- Arguments are split on whitespace; quoted arguments are not interpreted.
- A matched command is always consumed and does not fall through to the LLM.
- `adminOnly: true` requires both a Wired admin account flag and membership in
  `BOT_ADMIN_ALLOWLIST`. Non-admins receive a permission notice.
- If a command handler throws or times out, the error is logged and the bot
  attempts to reply `Command failed. Check the bot logs for details.` (subject
  to `mode`/write gates and reply availability). In dry-run or with writes
  disabled, the fallback notice may itself be suppressed.
- Core admin commands (`!bot ...`, configured by `BOT_ADMIN_PREFIX`) run before
  plugin commands and take precedence.

Handler signature:

```ts
ctx.command("say", async (invocation, event) => {
  // invocation: { name, args, argv }
  // event: PluginMessageEvent that triggered the command
  await ctx.actions.reply(event, invocation.args || "Usage: !say <text>");
});
```

## Actions reference

All action methods return promises and throw `WiredError` on validation,
capability, write-gate, or client errors.

| Action | Behavior |
| --- | --- |
| `sendChat(chatId, text, options?)` | Sends `SAY`/`ME` to a chat. Supports pictures, reply entry, and extra attributes. |
| `sendPrivate(userId, text, options?)` | Sends a private message. Does not support `ME` actions or `replyEntryId`. |
| `writeBoard(conversation, text, options?)` | Writes to a board/topic conversation (`b<n>` or `t<n>`). Supports pictures, reply entry, and extra attributes. |
| `reply(event, text, options?)` | Replies to a message event: chat -> `sendChat`, DM -> `sendPrivate`, board -> `writeBoard` (replying to `event.entryId` when the change capability supports replies). `news` events throw. |
| `editEntry(entryId, text, attributes?)` | Edits an existing entry. Consumes the shared edit budget. |
| `deleteEntry(entryId)` | Deletes an entry. Consumes the shared write budget. |
| `react(entryId, emoji)` | Adds a reaction (`add = true`). Consumes the reaction budget and requires change capability v2. |
| `uploadPicture(name, data)` | Uploads a `Buffer` and returns `{ picture, type?, size, name?, width?, height?, dryRun? }`. |
| `downloadPicture(id)` | Downloads a picture through `client.getPicture(id)` and returns `{ picture, bytes }`. |

### Gates, budgets, and dry-run

- In `dry-run`, write actions validate and log `plugin dry-run would write`
  without calling the client. `uploadPicture` returns
  `{ picture: "dry-run", size, dryRun: true }` after logging.
- In `run`, write actions require `WIRED_ALLOW_WRITE=1` (or
  `BOT_ALLOW_WRITE=1`); otherwise they throw `WRITE_DISABLED`.
- Chat, board, edit, delete, reaction, and picture-upload actions wait on the
  same per-account budgets as the bot core. Under sustained load they can wait;
  a plugin timeout aborts the wait instead of leaving an untracked send queued.
- Text is normalized with `sanitizeWiredText` before sending.
- A message needs non-empty text or at least one picture; pictures require the
  Wired `pictures` capability; replies require change capability v2; `ME`
  actions cannot carry pictures.
- `options.attributes` appends raw Wired outgoing attributes for advanced use.

### Pictures

Outgoing pictures use the Wired upload flow:

1. `client.attachPicture(name, data)` uploads the bytes and returns a picture id.
2. The ids are sent in one message via the `pictures` attribute joined by
   `\x1d` (the client handles the protocol encoding).

`ctx.actions.reply(event, text, { pictures: [{ name, data }] })` performs both
steps in order. Multiple pictures can be included in one message; Wired picture
ids are short-lived, so plugins should store bytes/files and upload again for
each post. Incoming messages expose `event.pictures` (`{ id, ... }[]`), and
`ctx.actions.downloadPicture(id)` retrieves bytes.

Example:

```ts
ctx.on("message", async (event) => {
  if (!event.text.includes(":cat:")) return false;
  const data = await Bun.file(`${ctx.dataDir}/cat.png`).bytes();
  await ctx.actions.reply(event, "", {
    pictures: [{ name: "cat.png", data: Buffer.from(data) }],
  });
  return true;
});
```

## Errors, timeouts, and shutdown

`BOT_PLUGIN_TIMEOUT_MS` defaults to `10000` milliseconds (`0` disables the
timeout). It bounds `setup`, every event/command handler, and `dispose`.

- Handler timeouts abort the dispatch timeout signal. Actions waiting on budgets
  or between steps abort; an already in-flight client request cannot always be
  cancelled by the underlying client.
- A timed-out message handler is logged and the event loop continues.
- A timed-out command logs the timeout and attempts the generic failure notice.
- A timed-out or failing `dispose` is logged; bot shutdown awaits disposal before
  closing SQLite state.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `BOT_PLUGINS` | `echo` | Comma-separated plugin names to load. Empty disables plugins. |
| `BOT_PLUGINS_DIR` | `./plugins` | Directory for external `.ts`/`.js` plugins. |
| `BOT_DATA_DIR` | `./data` | Base for persistent data; plugins use `<dataDir>/plugins/<name>`. |
| `BOT_COMMAND_PREFIX` | `!` | Prefix for plugin commands; must be non-empty without whitespace/control characters. |
| `BOT_PLUGIN_TIMEOUT_MS` | `10000` | Timeout for setup, handlers, and dispose; `0` disables. |
| `BOT_ADMIN_ALLOWLIST` | — | Comma-separated logins allowed to satisfy `adminOnly` / `ctx.isAdmin`, together with the Wired server `admin` flag. |

## Local-only plugins and Docker

The repository intentionally excludes personal/local plugins and their data:

- `.gitignore` excludes `/plugins/`, `/data/`, and `.env*`.
- `.dockerignore` excludes `/plugins` and `/data` from image builds.
- The Docker image creates an empty `/app/plugins` directory and does not bake
  local plugins or image data into the image.

For Docker Compose, `compose.yaml` mounts `./plugins` read-only at
`/app/plugins` and uses a persistent `/data` volume (`BOT_DATA_DIR=/data`).
Plugin data therefore persists in `/data/plugins/<name>` across container
restarts. Enable a local plugin with `BOT_PLUGINS=echo,imagebot`. If you use a
bind mount for `/data`, make sure the container user can write it; otherwise
use the named volume.

A local plugin can keep files under `ctx.dataDir`, for example an image library
with `images.json` and `images/`. This is the recommended pattern for personal
plugins such as the excluded imagebot: keep the source in `./plugins/`, keep
data under `<BOT_DATA_DIR>/plugins/<name>`, and never commit either directory.

## Testing plugins

Unit-test plugins with a fake `WiredClient` or an in-memory `PluginHost`; the
repository's `test/plugins.test.ts` covers command dispatch, consumption,
admin checks, picture attributes, dry-run behavior, failure isolation, and
timeouts. Run:

```sh
bun run typecheck
bun test
```

Keep plugin handlers deterministic and bounded; do network or file work inside a
handler only when necessary and honor the timeout semantics above.
