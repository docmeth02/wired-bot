# syntax=docker/dockerfile:1

FROM oven/bun:1.4.4-alpine AS deps
WORKDIR /app
COPY package.json bun.lock ./
COPY vendor ./vendor
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.4-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY package.json bun.lock ./
COPY vendor ./vendor
COPY src ./src
RUN mkdir -p /data /app/plugins && chown -R bun:bun /app /data
ENV BOT_STATE_DB=/data/state.db
ENV BOT_DATA_DIR=/data
VOLUME ["/data"]
USER bun
CMD ["bun", "run", "src/cli.ts", "run"]
