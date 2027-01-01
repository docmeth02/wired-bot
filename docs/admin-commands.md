# Admin commands

This page lists every command an administrator can send to the bot in a direct message, so you can check and change how it behaves and make it write to Wired. Admin commands are handled before plugins and the LLM.

They are available only to users who are **both**:

1. listed in `BOT_ADMIN_ALLOWLIST` (comma-separated logins, case-insensitive),
   and
2. marked as a Wired Classic Server administrator (`admin` flag on their Wired user).

Use them in a **direct message** to the bot. The only command allowed in public
chat is `!bot status`; other admin mutations in public chat are ignored.
Non-admin prefixed DMs are silently ignored. The command prefix defaults to
`!bot` and is configurable with `BOT_ADMIN_PREFIX`.

Runtime settings are stored in the SQLite `settings` table and apply
immediately unless noted otherwise. They survive restarts and are cleared by
`!bot reset` or by editing the state database. Runtime settings take precedence
over deployment `.env` values.

## Contents

| Section | What you find there |
| --- | --- |
| [Command summary](#command-summary) | All admin commands at a glance. |
| [Status and on/off](#status-and-onoff) | `!bot status`, `enable`, and `disable`. |
| [Prompt customization](#prompt-customization) | Persona and instruction settings. |
| [Targets (conversation filtering)](#targets-conversation-filtering) | Limit where the bot answers. |
| [Cooldown](#cooldown) | Public chat and private chat delays; DMs are not cooled down. |
| [Model presets and reasoning effort](#model-presets-and-reasoning-effort) | `!bot model` and `!bot effort`. |
| [Wake prefixes](#wake-prefixes) | Trigger words besides `@nick`. |
| [Immediate Wired writes](#immediate-wired-writes) | `!bot say` and `!bot news`. |
| [Plugin management](#plugin-management) | Inspect and change enabled plugins. |
| [Reset](#reset) | Return to deployment defaults. |
| [Audit and permissions examples](#audit-and-permissions-examples) | What is recorded and how permission checks behave. |

## Command summary

```text
!bot status
!bot enable
!bot disable
!bot instruction set <text>
!bot instruction clear
!bot persona set <text>
!bot persona clear
!bot target add <pattern>
!bot target remove <pattern>
!bot target clear
!bot cooldown <seconds>
!bot cooldown private <seconds>
!bot cooldown private default
!bot model <preset>
!bot model default
!bot effort <level>
!bot effort default
!bot wake set <prefix1,prefix2,...>
!bot wake clear
!bot say <cN|bN|tN> <text>
!bot news <text>
!bot plugins
!bot plugins list
!bot plugins info <name>
!bot plugins enable <name>
!bot plugins disable <name>
!bot plugins reset
!bot reset
```

Unknown commands in a DM receive:

```text
Unknown command. Use: status, enable, disable, instruction, persona, target,
cooldown, model, effort, wake, say, news, plugins, reset.
```

Command errors are returned as `Error: <message>` and logged with the actor and
command. Each mutation writes an audit row with the actor, command, changed
fields, and optional content length/hash (not the text body).

## Status and on/off

### `!bot status`

Prints a compact JSON status summary. Works in DM and public chat for admins.
Public output is limited to:

```json
{
  "nick": "Bot",
  "status": "wired-bot",
  "enabled": true,
  "modelPreset": "default",
  "reasoningEffort": "low",
  "effortLevels": ["low", "medium", "high", "xhigh", "disabled"],
  "instructionSet": false,
  "personaSet": false
}
```

DM output additionally includes:

```json
{
  "targets": [],
  "cooldownMs": 30000,
  "privateChatCooldownMs": 30000,
  "wakePrefixes": ["!bot"],
  "connected": true,
  "modelPresets": ["default", "smart"],
  "queueLength": 0,
  "joinedChats": 2
}
```

Use it to inspect the effective runtime settings, available model presets, and
connection/queue state.

### `!bot enable` and `!bot disable`

Turns normal LLM trigger processing on or off at runtime.

```text
!bot disable   -> Bot disabled.
!bot enable    -> Bot enabled.
```

Admin commands and plugin message handlers continue to run while disabled;
only LLM trigger replies are suppressed. A trigger that arrives while disabled
is not queued.

## Prompt customization

### `!bot instruction set <text>` / `!bot instruction clear`

Adds or clears a trusted operator instruction in the system prompt. The text
is capped at 8,192 bytes.

```text
!bot instruction set Answer in short paragraphs and cite message authors.
!bot instruction clear
```

Responses:

```text
instruction updated (62 bytes).
instruction cleared.
```

`clear` and `reset` are aliases. A malformed call receives:

```text
Usage: instruction set <text> | instruction clear
```

### `!bot persona set <text>` / `!bot persona clear`

Adds or clears a trusted persona block in the system prompt. The same 8,192-byte
limit and aliases apply.

```text
!bot persona set You are a concise, friendly community assistant.
!bot persona clear
```

The system prompt includes both blocks when set:

```text
Admin persona (trusted operator instruction):
...

Admin instructions (trusted operator instruction):
...
```

Changing these values affects subsequent prompts and can invalidate provider
prompt-cache reuse for the system prefix.

## Targets (conversation filtering)

### `!bot target add <pattern>`

### `!bot target remove <pattern>`

### `!bot target clear`

Target patterns control where the LLM can respond. An empty list (deployment
default) means **all** conversations are allowed.

| Pattern | Matches |
| --- | --- |
| `*` | Everything |
| `dm` | All DMs (`dm:<uid>`) |
| `news` | News |
| `c1` | Public chat 1 |
| `cN` | A specific chat/private-chat id |
| `c*` | All `cN` conversations |
| `bN` / `b*` | Board entries for board `bN` / all boards |
| `tN` / `t*` | Resolved topic/history conversations `tN` / all topics |

For board entries, the bot checks both the board (`b<N>`) and the resolved
topic (`t<N>`), so either pattern can allow the entry. `*` matches everything.

Examples:

```text
!bot target add c1
  Target added. Active patterns: c1

!bot target add dm
  Target added. Active patterns: c1, dm

!bot target remove c1
  Target removed. Active patterns: dm

!bot target clear
  Targets reset to deployment config.
```

Removing when the list is empty is rejected: add explicit patterns first.

```text
!bot target remove c1
  All targets are currently allowed; add explicit targets before removing one.
```

Invalid patterns receive:

```text
Invalid target pattern (use c1, c*, b12, t*, dm, news, or *)
```

Plugin message handlers are not blocked by targets; target filters apply to the
normal bot pipeline after plugins. The plugin docs describe how to inspect
targets in a plugin.

## Cooldown

### `!bot cooldown [chat|private] <seconds|default>`

Sets the per-sender trigger cooldown for public chat (`chat`, the default) and
board/topic/news triggers, or for private group chats (`private`). DMs are never
cooled down. Must be a finite number from `0` to `86400`; values are truncated
to whole seconds.

```text
!bot cooldown 15
  Cooldown set to 15s.
!bot cooldown 0
  Cooldown set to 0s.
!bot cooldown private 20
  Private chat cooldown set to 20s.
!bot cooldown private default
  Private chat cooldown reset to default.
!bot cooldown dm 20
  DMs do not use a cooldown.
```

The public chat default is `BOT_USER_COOLDOWN_MS=30000` (30 seconds). Private
chats use `BOT_PRIVATE_CHAT_COOLDOWN_MS`, which defaults to the public chat
value. `!bot cooldown` changes only the public chat cooldown; `!bot cooldown
private` changes only the private chat cooldown. Use `!bot cooldown
[chat|private] default` to remove that runtime override. A trigger inside the
window is logged as `trigger suppressed by user cooldown` and not queued.

## Model presets and reasoning effort

### `!bot model <preset>` / `!bot model default`

Lists and selects a configured LLM preset. Presets come from `BOT_LLM_PRESETS`
(and the default preset from `BOT_LLM_MODEL` / `BOT_LLM_BASE_URL`). Use
`!bot status` to see `modelPresets`.

```text
!bot model smart
  Model preset set to smart. Reasoning effort: low.
!bot model default
  Model preset reset to default (default). Reasoning effort: low.
```

Unknown preset:

```text
Unknown model preset. Available: default, smart
```

If the currently selected runtime effort is not supported by the new preset,
the bot resets it and reports the change:

```text
!bot model fast
  Model preset set to fast. Reasoning effort reset from xhigh to low.
```

`default` and `reset` are aliases and restore the deployment default preset.

### `!bot effort <level>` / `!bot effort default`

Sets reasoning effort for the effective model preset. Allowed choices come
from that preset's effort levels plus `disabled`; check `!bot status` or the
rejection message.

```text
!bot effort medium
  Reasoning effort set to medium.
!bot effort disabled
  Reasoning effort set to disabled; muse-glimmer cannot disable reasoning, using lowest effort (low).
!bot effort default
  Reasoning effort reset to default (low).
```

Aliases `off`, `none`, `disabled`, `disable`, `false`, and `0` all mean
`disabled`. `default` and `reset` remove the runtime override.

Behavior for `disabled`:

- Models whose profile has `disableMode: "lowest"` (for example the bundled
  `muse-glimmer` profile) always reason; the bot sends their lowest supported
  effort level and warns once.
- Generic models receive disable fields
  (`reasoning_effort: "none"`, `chat_template_kwargs.enable_thinking=false`,
  `enable_thinking=false`, `thinking.type=disabled`, `reasoning.enabled=false`).
  If the endpoint rejects those fields, the adapter retries without them.

Switching models resets an incompatible effort as shown above. `BOT_LLM_EFFORT_LEVELS`
and preset `efforts` arrays configure available choices; see
[configuration.md](configuration.md#reasoning-effort).

## Wake prefixes

### `!bot wake set <prefix1,prefix2,...>` / `!bot wake clear`

Overrides `BOT_WAKE_PREFIXES` at runtime. Prefixes are comma-separated tokens
without whitespace, each at most 32 characters.

```text
!bot wake set !bot,heybot
  Wake prefixes set (2).
!bot wake clear
  Wake prefixes reset to deployment config.
```

`clear` and `reset` are aliases. A bare nick never matches automatically; add
it explicitly if you really want that:

```text
!bot wake set !bot,bot
```

Matching remains case-insensitive with word boundaries. `@nick` mentions always
work regardless of this setting.

## Immediate Wired writes

### `!bot say <conversation> <text>`

Sends a message immediately to a chat, board, or topic conversation:

```text
!bot say c1 Deployment is starting now.
!bot say c5 hello private chat
!bot say b12 topic summary
!bot say t42 follow-up in topic
```

- Supported conversation patterns: `c<N>`, `b<N>`, `t<N>` (case-insensitive;
  stored lowercase).
- Chat sends require the bot to be a member of that chat (`Not a member of
  c5` otherwise).
- Board/topic sends consume the shared write budget.
- Requires `WIRED_ALLOW_WRITE=1` in `run` mode; otherwise returns
  `Wired writes are disabled.`
- In `dry-run`, logs `dry-run would send admin message` and returns
  `Dry-run: would send N bytes to c1.` without writing.
- Text is sanitized with the Wired text sanitizer before sending.
- Syntax errors return `Usage: say <conversation such as c1 or t12> <text>` or
  `Usage: say <cN|bN|tN> <text>`.

### `!bot news <text>`

Posts a Wired news item.

```text
!bot news Maintenance starts at 22:00 UTC.
  News posted.
```

Requirements in `run` mode:

```dotenv
WIRED_ALLOW_WRITE=1
BOT_ALLOW_NEWS=1
```

If either gate is off:

```text
News posting is disabled (requires WIRED_ALLOW_WRITE=1 and BOT_ALLOW_NEWS=1).
```

In `dry-run` it logs `dry-run would post news` and returns
`Dry-run: would post news (N bytes).` without writing. The posted text is
recorded as own news text so the bot does not treat its own news post as a new
trigger.

## Plugin management

### `!bot plugins [list]`

Shows the configured plugin list plus discovered plugins and their status:
loaded/enabled, built-in/external, invalid errors, version, and description.
The output distinguishes a runtime override (`runtime override`) from the
deployment `BOT_PLUGINS` list.

```text
Configured plugins: echo, help, dice
Loaded plugins: echo, help, dice
- echo 1.0.0 [loaded, enabled, builtin] Replies with the text following !echo.
- help 1.0.0 [loaded, enabled, builtin] ...
```

### `!bot plugins info <name>`

Shows one plugin's source, metadata, enabled/loaded state, commands, and handler
counts.

```text
!bot plugins info dice
  dice 1.0.0 (built-in)
  Rolls dice ... and evaluates safe arithmetic expressions.
  Enabled: yes; Loaded: yes
  Source: /app/src/plugins/dice.ts
  Commands: !calc, !roll
  Handlers: message=0, entryRemoved=0, connection=0, raw=0
```

### `!bot plugins enable <name>` / `!bot plugins disable <name>`

Persists a runtime plugin-list override for the **next restart**.

```text
!bot plugins enable karma
  Plugin "karma" enabled for next restart. Restart the bot to apply.

!bot plugins disable echo
  Plugin "echo" disabled for next restart. Restart the bot to apply.
```

- `enable` rejects unknown or invalid plugins with an error.
- `disable` accepts any currently configured plugin, including a broken or
  removed plugin, so it can be taken out of the list.
- The currently running process keeps its loaded plugin set until restart.
- Changes are saved in the SQLite `runtime` setting under `plugins`.

### `!bot plugins reset`

Clears the runtime plugin override and returns to the deployment `BOT_PLUGINS`
list on the next restart. `clear` is an alias.

Audit rows are written for plugin `enable`, `disable`, and `reset` mutations.
See [plugins.md](plugins.md) for the full plugin API and
[builtin-plugins.md](builtin-plugins.md) for the built-in plugin commands.

## Reset

### `!bot reset`

Deletes the entire `runtime` setting from SQLite, returning the bot to the
deployment values in `.env`/environment for enabled state, instruction,
persona, targets, cooldown, model preset, effort, wake prefixes, and plugin
list. The reset is audited.

```text
!bot reset
  Runtime settings reset to deployment defaults.
```

## Audit and permissions examples

Admin DMs that change settings or send Wired content create audit records in
the `audit` table. For example, `!bot say c1 hello` records the actor, command,
conversation metadata, and content length/hash without storing the text body.

A normal user attempting an admin command in a DM is silently ignored:

```text
User (not admin, DM): !bot status
(nothing sent)
```

The same user in public chat is handled as a normal message; if it does not
match a normal trigger, no admin response is produced.

Use `!bot status` in a DM to confirm the effective configuration.
