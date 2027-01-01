# Running the bot with Docker

This page helps you run wired-bot with Docker after [First steps with the bot](first-steps.md): the published image and Compose files, updates, volumes and backups, local builds, avatars, plugins, and troubleshooting.

## Contents

| Section | What you find there |
| --- | --- |
| [Published image and Compose files](#published-image-and-compose-files) | Where the image comes from and what the Compose files do. |
| [Updates](#updates) | Pull a newer image or change settings. |
| [Local source build](#local-source-build) | Build and run your own copy of the code. |
| [Data, backups, and migration](#data-backups-and-migration) | Where state lives and how to back it up. |
| [Avatar image](#avatar-image) | Add a custom bot avatar without changing the image. |
| [External/local plugins in Docker](#externallocal-plugins-in-docker) | Add your own plugins and keep their data. |
| [Troubleshooting checklist](#troubleshooting-checklist) | Common startup and write problems. |

## Published image and Compose files

The multi-architecture image (`linux/amd64`, `linux/arm64`) is built by GitHub
Actions and published to GHCR:

```text
ghcr.io/docmeth02/wired-bot:latest
```

Repository Compose files:

| File | Purpose |
| --- | --- |
| `compose.yaml` | Published image, `.env`, persistent `/data` volume, `host.docker.internal` mapping, read-only `./plugins` mount. |
| `compose.build.yaml` | Overlay for building the local source tree as `wired-bot:local`. |
| `compose.icon.yaml` | Optional overlay mounting `./bot.png` at `/app/bot.png:ro`; set `BOT_ICON_PATH=/app/bot.png` in `.env` to use it. |

The image runs as the non-root `bun` user and stores:

- SQLite state: `/data/state.db` (`BOT_STATE_DB`)
- plugin data root: `/data` (`BOT_DATA_DIR`), with per-plugin directories at
  `/data/plugins/<name>`
- external plugins: `/app/plugins` read-only from `./plugins`
- no `.env`, secrets, or bundled avatar

## Updates

Pull a newer image and recreate the container after changing `.env` or updating `wired-bot`:

```sh
docker compose pull wired-bot
docker compose up -d --force-recreate wired-bot
docker compose logs -f wired-bot
```

The `/data` volume is kept across recreations, so settings, conversations, and plugin data survive. Healthy startup logs include `starting`, `connected`, `reconciled conversation`, and `connection ready`.

If the Wired server certificate changes, or you move to another server, run the fingerprint command again and update `WIRED_TLS_FINGERPRINT`:

```sh
docker compose run --rm wired-bot bun run src/cli.ts fingerprint
```

The fingerprint is a certificate pin; normal connections still verify the certificate. If the server has a publicly trusted certificate or you configure `WIRED_TLS_CA`, the fingerprint is optional.

## Local source build

Build and run a local image:

```sh
docker build -t wired-bot:local .
docker run --rm --env-file .env \
  -e BOT_STATE_DB=/data/state.db \
  -v wired-bot-data:/data \
  wired-bot:local
```

Build through Compose with the local overlay:

```sh
docker compose -f compose.yaml -f compose.build.yaml up -d --build
```

A local ignored override file (for example `compose.override.yaml`, excluded
via `.git/info/exclude` or your own local tooling) can bind-mount local state
for development:

```yaml
services:
  wired-bot:
    image: wired-bot:local
    build:
      context: .
    environment:
      WIRED_SERVER_URL: host.docker.internal:2000
    volumes:
      - ./data:/data
```

If using a host bind mount for `/data`, ensure the container user (`bun`, uid
1000) can write it; otherwise use the named `wired-bot-data` volume.

## Data, backups, and migration

The Compose named volume declared as `wired-bot-data` (Docker normally creates
it as `<project>_wired-bot-data`) holds:

```text
/data/
├── state.db                 # SQLite settings, messages, dedupe, audit, news, chats
└── plugins/
    └── <plugin>/
        └── ...              # persistent plugin files (karma.json, reminders.json, images/...)
```

Backup/restore example (look up the actual Docker volume name):

```sh
docker compose stop wired-bot
VOLUME=$(docker volume ls --format '{{.Name}}' | grep 'wired-bot-data' | head -n1)
test -n "$VOLUME"
docker run --rm -v "$VOLUME:/data" -v "$PWD:/backup" \
  alpine tar czf /backup/wired-bot-data.tgz -C /data .
docker compose up -d
```

- `state.db` is created with mode `0600` where supported.
- Admin runtime settings (`!bot ...`) live in `state.db` and survive container
  recreation because `/data` is persistent.
- Runtime plugin enable/disable overrides also live in `state.db`.
- To reset state, stop the container and remove the volume or replace the
  state file intentionally; do not delete data while the process is running.

## Avatar image

The repository and image ship **no avatar**. To use a custom avatar:

1. Place an image file (for example `bot.png`, max 180,000 bytes) somewhere
   outside git or ignored by `.gitignore`/`.dockerignore`.
2. Mount it into the container and set `BOT_ICON_PATH`.

With the provided overlay:

```sh
docker compose -f compose.yaml -f compose.icon.yaml pull
docker compose -f compose.yaml -f compose.icon.yaml up -d
```

Set in `.env`:

```dotenv
BOT_ICON_PATH=/app/bot.png
```

Or mount manually:

```sh
docker run --env-file .env \
  -v "$PWD/your-icon.png:/app/icon.png:ro" \
  -e BOT_ICON_PATH=/app/icon.png \
  ghcr.io/docmeth02/wired-bot:latest
```

The bot sends the configured icon on login/reconnect and stores its bytes in
memory; it is not written into the repository or image.

## External/local plugins in Docker

- `compose.yaml` mounts `./plugins` read-only at `/app/plugins`. The image does
  not bake local plugins in.
- Plugin module files live in `./plugins/<name>.ts` or `.js`; optional metadata
  can be supplied in `./plugins/<name>.json`.
- Plugin data is written under `/data/plugins/<name>` (on the persistent
  volume), not under the read-only plugin source mount.
- Enable plugins in `.env`:

  ```dotenv
  BOT_PLUGINS=echo,help,dice,imagebot
  ```

  or from an admin DM (then restart the container):

  ```text
  !bot plugins enable imagebot
  ```

  ```sh
  docker compose restart wired-bot
  ```

- Inspect/validate inside the running container:

  ```sh
  docker compose exec -T wired-bot bun run src/cli.ts plugins list
  docker compose exec -T wired-bot bun run src/cli.ts plugins validate imagebot
  ```

- A local plugin such as `imagebot` can keep its own files under
  `/data/plugins/imagebot` (for example `images.json` and `images/`). Keep its
  source and data out of git; the repository ignores `/plugins/` and `/data/`.

See [Writing plugins](plugins.md) for the full plugin API and
[Plugins that come with the bot](builtin-plugins.md) for bundled plugins.

## Troubleshooting checklist

| Symptom | Check |
| --- | --- |
| Logs only show `starting` with `server":"localhost:2000"` | Inside Docker, `localhost` is the container. Set `WIRED_SERVER_URL=host.docker.internal:2000` (Docker Desktop/Compose) or the Wired host/service name; then run the fingerprint probe. |
| `TLS fingerprint not configured` | Copy the `set` line into `.env` and restart, or configure `WIRED_TLS_CA`/a trusted certificate. |
| `WIRED_TLS_FINGERPRINT` mismatch | The server certificate changed or the wrong server/port is configured; re-run `fingerprint` after verifying the server. |
| `WIRED_ALLOW_WRITE=1` required | Set it only when you want the bot to write; use `dry-run` to inspect triggers/plugins first. |
| `BOT_ICON_PATH file does not exist` | The avatar-free image has no `/app/bot.png`; remove `BOT_ICON_PATH` or mount a file and point at it. |
| Plugin not found after `!bot plugins enable` | Restart the container; plugin list changes apply on the next start. |
| Plugin data missing | Check that `/data` is the persistent volume and the container user can write it. |
| Old image missing a new built-in | Rebuild local (`docker compose -f compose.yaml -f compose.build.yaml build`) or pull the latest published image. |
