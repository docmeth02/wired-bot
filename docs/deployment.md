# Deployment

This page covers Docker/Compose deployment, TLS fingerprint bootstrap, volumes,
local builds, avatars, and plugin persistence. For local Bun usage see the
[README](../README.md) and [CLI](cli.md).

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

## First install (Docker / Compose)

1. Prepare `.env` from `.env.example` and restrict permissions:

   ```sh
   cp .env.example .env
   chmod 600 .env
   ```

2. Set `WIRED_SERVER_URL` to an address reachable **from inside the
   container**:

   ```dotenv
   # Docker Desktop with Wired on this Mac:
   WIRED_SERVER_URL=host.docker.internal:2000
   # Wired as another Compose service:
   # WIRED_SERVER_URL=wired-server:2000
   # Remote server:
   # WIRED_SERVER_URL=wired.example.com:2000
   ```

   `localhost`/`127.0.0.1` inside the container refers to the container itself.
   The bot retries a loopback URL through `host.docker.internal` with a warning,
   but setting the reachable address explicitly is recommended.

3. Pull and run the one-shot fingerprint probe:

   ```sh
   docker compose pull
   docker compose run --rm wired-bot bun run src/cli.ts fingerprint
   ```

   It prints the line to add:

   ```text
   WIRED_TLS_FINGERPRINT=sha256:<64 hex chars>
   ```

4. Add that line to `.env`, fill in Wired credentials and LLM settings, then
   start the bot:

   ```sh
   docker compose up -d
   docker compose logs -f wired-bot
   ```

   Healthy startup logs include `starting`, `connected`, `reconciled
   conversation`, and `connection ready`. The echo/built-in plugins log their
   loaded status when enabled.

### If the fingerprint is left unset

Startup probes the server when no pin, CA, or insecure flag is configured and
logs one of:

```text
TLS fingerprint not configured {"server":"host.docker.internal:2000","fingerprint":"sha256:...","set":"WIRED_TLS_FINGERPRINT=sha256:...","hint":"Add this line to .env and restart the bot."}
```

or, if unreachable:

```text
TLS fingerprint not configured and server certificate could not be read {"server":"localhost:2000","error":"...","hint":"Inside Docker, localhost is the container itself; set WIRED_SERVER_URL to host.docker.internal or the Wired server host."}
```

Copy the `set` value into `.env`, correct `WIRED_SERVER_URL` if needed, and
recreate:

```sh
docker compose up -d --force-recreate wired-bot
```

The fingerprint is a certificate pin; actual bot connections still perform TLS
verification. If the server has a publicly trusted certificate or you configure
`WIRED_TLS_CA`, the fingerprint is optional.

### Plain `docker run` probe

```sh
docker run --rm --env-file .env \
  -e WIRED_SERVER_URL=host.docker.internal:2000 \
  ghcr.io/docmeth02/wired-bot:latest \
  bun run src/cli.ts fingerprint
```

For a Linux host where `host.docker.internal` is not defined by default, add it
explicitly:

```sh
docker run --add-host=host.docker.internal:host-gateway ...
```

Compose already maps it in `compose.yaml` via
`extra_hosts: host.docker.internal:host-gateway`.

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

See [plugins.md](plugins.md) for the full plugin API and
[builtin-plugins.md](builtin-plugins.md) for bundled plugins.

## CI and image publishing

GitHub Actions runs:

1. typecheck and test (`bun install --frozen-lockfile`, `bun run typecheck`,
   `bun test`), and
2. a multi-architecture Docker build/push.

Pushes to `main`, version tags, and manual workflow runs publish to GHCR; pull
requests build the image without pushing.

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
