# First steps with the bot

This page is for someone who has a Wired Classic Server and wants to run the bot on it. When you finish, the bot is running in Docker, answers when you mention it, and you know how to try it before letting it write.

## What the bot does

`wired-bot` joins your Wired Classic server as a normal account. When someone mentions it with `@Bot`, replies to one of its entries, or writes `!bot`, it sends that message and the recent conversation to a language model and writes the answer back. It can also read news, boards, and recent entries when the model asks for them.

A short example:

```text
You: @Bot what did we decide about the release?
Bot: We moved the release to Friday and kept the same download links.

You: !bot status
Bot: {"nick":"Bot","status":"wired-bot", ...}
```

## What you need

- A **Wired Classic Server 2.1** that the bot can reach. It should be version 2.1, because older versions do not support all replies. The bot can use public chat, private chats, direct messages, boards, and news.
- An **account for the bot** on that server. A normal account is enough. It must be allowed to read the chats, boards, and news where it should answer, and to write in the chats and boards where you want replies. It does not need administrator rights. For private chats, invite it or keep `BOT_AUTOJOIN=1`. If you later use plugins that upload pictures or create boards, give it those rights too.
- **Docker** with Docker Compose.
- A **language model** service. You need its address, the model name, and an API key if the service asks for one. It must use the OpenAI-compatible chat format, as most hosted and local model tools do.
- Your own Wired login, added to `BOT_ADMIN_ALLOWLIST`, and the Wired `admin` flag on your account for the admin commands.

**What people write to the bot goes to that language model.** Use a provider you trust. If the model runs on your own computer or network, the messages stay at home.

## Set it up with Docker

1. Get the bot files and enter the folder:

   ```sh
   git clone https://github.com/docmeth02/wired-bot.git
   cd wired-bot
   ```

2. Copy the example environment file and make a small `.env`:

   ```sh
   cp .env.example .env
   chmod 600 .env
   ```

   Change at least these values:

   ```dotenv
   WIRED_SERVER_URL=host.docker.internal:2000
   WIRED_USERNAME=bot
   WIRED_PASSWORD=choose-a-password
   WIRED_TLS_FINGERPRINT=
   BOT_NICK=Bot
   BOT_ADMIN_ALLOWLIST=your_wired_login
   BOT_LLM_BASE_URL=https://api.example.com/v1
   BOT_LLM_MODEL=your-model
   BOT_LLM_API_KEY=your-api-key
   WIRED_ALLOW_WRITE=0
   BOT_DRY_RUN=1
   ```

   `host.docker.internal:2000` works for a Wired server on the same Mac or Windows computer with Docker Desktop. Use the Wired server's hostname or service name for a remote server or another container. Do not use `localhost` inside the container: it means the container itself. `WIRED_PASSWORD_FILE` is a better choice than `WIRED_PASSWORD` when you can mount a secret file.

3. Pull the image and read the server certificate fingerprint:

   ```sh
   docker compose pull
   docker compose run --rm wired-bot bun run src/cli.ts fingerprint
   ```

   Add the printed line to `.env`:

   ```dotenv
   WIRED_TLS_FINGERPRINT=sha256:<printed value>
   ```

4. Try the bot without writing. It connects, follows the conversation, and logs what it would do, but does not call the model or send anything to Wired:

   ```sh
   docker compose run --rm wired-bot bun run src/cli.ts dry-run
   ```

   If you want to see a real model answer without writing to Wired, use `docker compose run --rm wired-bot bun run src/cli.ts dry-run --call-llm`. That prints the prompt and answer in your terminal.

5. Let the bot write. Set these values in `.env`:

   ```dotenv
   WIRED_ALLOW_WRITE=1
   BOT_DRY_RUN=0
   ```

   Start it in the background and watch the log:

   ```sh
   docker compose up -d
   docker compose logs -f wired-bot
   ```

   Wait until the log says `connection ready`. You can now mention the bot in public chat, reply to one of its entries, or send it a direct message.

## Talk to it and first admin commands

Use `@Bot <question>` in public or private chat, reply to a bot message, or write `!bot <text>` as a wake prefix. From your own account, send admin commands in a **direct message** to the bot:

```text
!bot status
!bot say c1 Hello from the bot
!bot plugins
```

- `!bot status` shows the current settings and connection state.
- `!bot say c1 <text>` sends a message to the public chat (`c1`), or use `bN`/`tN` for a board or topic.
- `!bot plugins` lists the plugins that are enabled and available.

Only an account that has the Wired `admin` flag and is listed in `BOT_ADMIN_ALLOWLIST` can use these commands. In public chat only `!bot status` is answered.

## Where to go on

- [Running the bot with Docker](deployment.md) — updates, volumes, backups, local builds, avatars, and plugins.
- [Admin commands](admin-commands.md) — every `!bot` command with examples.
- [How the bot behaves](builtin-functions.md) — when it answers, how it replies, and what it can read.
- [Plugins that come with the bot](builtin-plugins.md) — the bundled plugins and their commands.
- [Writing plugins](plugins.md) — for developers who want to add a plugin.
- [Configuration](configuration.md) and [Command line](cli.md) — every setting and CLI mode.
