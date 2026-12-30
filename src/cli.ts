#!/usr/bin/env bun
import { WiredClient, WiredError } from "@wired/client";
import { existsSync } from "node:fs";
import { Database } from "bun:sqlite";
import { WiredBot, type BotMode } from "./bot.ts";
import { createBudgets, systemClock } from "./budget.ts";
import type { BotConfig } from "./config.ts";
import { loadBotConfig } from "./config.ts";
import { createLogger, type Logger } from "./log.ts";
import { discoverPlugins, loadPluginDefinition } from "./plugin-host.ts";
import { WiredRenderer } from "./renderer.ts";
import { BotState } from "./state.ts";
import {
  isLoopbackHost,
  isRunningInContainer,
  loadFingerprintClientConfig,
  probeTlsFingerprintWithDockerFallback,
} from "./tls-fingerprint.ts";
import { createWiredPort } from "./wired-port.ts";

const APP_NAME = "wired-bot";
const APP_VERSION = "0.1.0";

interface CliArgs {
  mode?: string;
  extra: string[];
  callLlm: boolean;
  text?: string;
  cleanup: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { extra: [], callLlm: false, cleanup: false, help: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else if (arg === "--call-llm") {
      args.callLlm = true;
    } else if (arg === "--cleanup") {
      args.cleanup = true;
    } else if (arg === "--text") {
      const value = argv[index + 1];
      if (value === undefined) throw new WiredError("USAGE", "--text requires a value");
      args.text = value;
      index++;
    } else if (arg.startsWith("-")) {
      throw new WiredError("USAGE", `Unknown option: ${arg}`);
    } else if (args.mode === undefined) {
      args.mode = arg;
    } else {
      args.extra.push(arg);
    }
  }
  return args;
}

const USAGE = `Usage: bun run src/cli.ts [mode] [options]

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
`;

async function runStreamDemo(config: BotConfig, text: string, cleanup: boolean, logger: Logger): Promise<void> {
  if (!config.allowWrite) throw new WiredError("WRITE_DISABLED", "stream-demo requires WIRED_ALLOW_WRITE=1");
  const client = new WiredClient(config.wired, { name: APP_NAME, version: APP_VERSION });
  const port = createWiredPort(client);
  const state = new BotState(":memory:");
  const budgets = createBudgets(config, systemClock);
  const renderer = new WiredRenderer({ port, config, budgets, state, logger });
  let entryId: string | undefined;
  try {
    port.start();
    await port.waitUntilReady(30_000);
    if (!port.isExtended || !port.hasCapability("entries") || !port.hasCapability("change")) {
      throw new WiredError("CAPABILITY_UNAVAILABLE", "stream-demo requires Wired 1.2 entries + change capabilities");
    }
    const session = renderer.createSession({ kind: "chat", chatId: 1, editable: true, conversation: "c1" });
    const words = text.split(/\s+/).filter((word) => word.length > 0);
    let partial = "";
    for (const word of words) {
      partial = partial.length === 0 ? word : `${partial} ${word}`;
      session.setText(partial);
      await systemClock.sleep(Math.min(400, Math.max(50, config.streaming.cadenceMs / 4)));
    }
    const result = await session.finish(partial);
    entryId = result.entryId;
    process.stdout.write(`${JSON.stringify({ mode: "stream-demo", ...result })}\n`);
  } finally {
    if (cleanup && entryId && port.isReady) {
      try {
        await client.deleteEntry(entryId);
        logger.info("deleted demo entry", { entryId });
      } catch (error) {
        logger.warn("failed to delete demo entry", { entryId, code: error instanceof WiredError ? error.code : undefined });
      }
    }
    renderer.stop();
    port.stop();
    state.close();
  }
}

 function readEffectivePluginNames(config: BotConfig): string[] {
  if (config.stateDb === ":memory:" || !existsSync(config.stateDb)) return config.plugins.enabled;
  const db = new Database(config.stateDb, { readonly: true });
  try {
    const row = db.query("SELECT value FROM settings WHERE key = ?").get("runtime") as { value: string } | null;
    if (!row) return config.plugins.enabled;
    const runtime: unknown = JSON.parse(row.value);
    if (runtime && typeof runtime === "object" && !Array.isArray(runtime) && "plugins" in runtime) {
      const plugins: unknown = runtime.plugins;
      if (Array.isArray(plugins) && plugins.every((item) => typeof item === "string")) {
        return plugins.map((item) => item.trim().toLowerCase()).filter((item) => item.length > 0);
      }
    }
  } catch {
    // A malformed or locked state DB falls back to the deployment plugin list.
  } finally {
    db.close();
  }
  return config.plugins.enabled;
}

async function runPluginsCli(args: string[]): Promise<void> {
  const sub = (args[0] ?? "list").toLowerCase();
  if (
    !["list", "validate"].includes(sub) ||
    (sub === "list" && args.length > 1) ||
    (sub === "validate" && args.length > 2)
  ) {
    process.stderr.write("Usage: plugins list | plugins validate <name>\n");
    process.exitCode = 2;
    return;
  }
  let config: BotConfig;
  try {
    config = loadBotConfig(process.env, { loadDotEnv: true, requireLlm: false });
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
    return;
  }
  if (sub === "list") {
    const entries = await discoverPlugins(config);
    const configured = new Set(readEffectivePluginNames(config));
    if (entries.length === 0) {
      process.stdout.write("No plugins found.\n");
      return;
    }
    for (const entry of entries) {
      const status = entry.valid ? (configured.has(entry.name) ? "enabled" : "disabled") : "invalid";
      const kind = entry.builtin === true ? "builtin" : "external";
      const version = entry.version !== undefined ? ` ${entry.version}` : "";
      const detail = entry.valid ? entry.description : entry.error;
      process.stdout.write(
        `${entry.name}\t${status}\t${kind}${version}${detail !== undefined ? `\t${detail}` : ""}\n`,
      );
    }
    return;
  }
  const name = (args[1] ?? "").trim().toLowerCase();
  if (!name) {
    process.stderr.write("Usage: plugins validate <name>\n");
    process.exitCode = 2;
    return;
  }
  try {
    const loaded = await loadPluginDefinition(name, config);
    const version = loaded.metadata.version !== undefined ? ` ${loaded.metadata.version}` : "";
    const description = loaded.metadata.description !== undefined ? ` - ${loaded.metadata.description}` : "";
    process.stdout.write(`OK ${name} (${loaded.builtin ? "builtin" : "external"})${version}${description}\n`);
  } catch (error) {
    process.stderr.write(`INVALID ${name}: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  let parsed: CliArgs;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    process.exit(2);
  }
  if (parsed.help) {
    process.stdout.write(USAGE);
    return;
  }
  const requestedMode = parsed.mode;
  const validModes = new Set(["observe", "dry-run", "stream-demo", "run", "fingerprint", "plugins"]);
  if (requestedMode !== undefined && !validModes.has(requestedMode)) {
    process.stderr.write(`Unknown mode: ${requestedMode}\n\n${USAGE}`);
    process.exit(2);
  }
  if (requestedMode !== "plugins" && parsed.extra.length > 0) {
    process.stderr.write(`Unexpected argument: ${parsed.extra[0]}\n\n${USAGE}`);
    process.exit(2);
  }
  if (requestedMode === "plugins") {
    await runPluginsCli(parsed.extra);
    return;
  }
  if (requestedMode === "fingerprint") {
    let probeServer: string | undefined;
    let probeHost: string | undefined;
    try {
      const probeConfig = loadFingerprintClientConfig(process.env);
      probeServer = `${probeConfig.host}:${probeConfig.port}`;
      probeHost = probeConfig.host;
      const result = await probeTlsFingerprintWithDockerFallback(
        probeConfig,
        probeConfig.connectTimeoutMs,
      );
      process.stdout.write(`WIRED_TLS_FINGERPRINT=sha256:${result.fingerprint}\n`);
      if (result.usedDockerHostFallback) {
        process.stderr.write(
          `Note: "${probeHost}" is the container itself inside Docker; probed ${result.host}:${probeConfig.port}. Set WIRED_SERVER_URL=${result.host}:${probeConfig.port} in .env.\n`,
        );
      }
      process.exit(0);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      process.stderr.write(`TLS fingerprint probe failed${probeServer ? ` for ${probeServer}` : ""}: ${detail}\n`);
      if (probeHost && isLoopbackHost(probeHost)) {
        process.stderr.write("Hint: inside Docker, localhost is the container itself; use host.docker.internal or the Wired server host in WIRED_SERVER_URL.\n");
      } else if (probeServer) {
        process.stderr.write("Hint: check WIRED_SERVER_URL, host/port reachability, and that the Wired server is running.\n");
      }
      process.exit(1);
    }
  }
  let config;
  try {
    config = loadBotConfig(process.env, {
      loadDotEnv: true,
      requireLlm: requestedMode === "run" || parsed.callLlm,
    });
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }

  const defaultMode: BotMode = config.dryRunDefault ? "dry-run" : config.allowWrite ? "run" : "observe";
  const mode = (requestedMode ?? defaultMode) as BotMode;
  if (parsed.callLlm && mode !== "dry-run") {
    process.stderr.write("--call-llm is only valid with dry-run\n");
    process.exit(2);
  }
  if (mode === "run" && !config.allowWrite) {
    process.stderr.write("run mode requires WIRED_ALLOW_WRITE=1 (or BOT_ALLOW_WRITE=1)\n");
    process.exit(1);
  }

  const needsFingerprint = !config.wired.tls.fingerprintSha256 && !config.wired.tls.insecure && !config.wired.tls.ca;
  let hostFallbackNote: string | undefined;
  let probedFingerprint: string | undefined;
  let fingerprintProbeError: string | undefined;
  if (needsFingerprint || (isRunningInContainer() && isLoopbackHost(config.wired.host))) {
    try {
      const result = await probeTlsFingerprintWithDockerFallback(config.wired);
      if (result.usedDockerHostFallback) {
        const originalHost = config.wired.host;
        config.wired.host = result.host;
        hostFallbackNote = `WIRED_SERVER_URL host "${originalHost}" is unreachable inside Docker; using ${result.host}:${config.wired.port}. Set WIRED_SERVER_URL=${result.host}:${config.wired.port} in .env.`;
      }
      if (needsFingerprint) probedFingerprint = result.fingerprint;
    } catch (error) {
      if (needsFingerprint) fingerprintProbeError = error instanceof Error ? error.message : String(error);
    }
  }

  const logger = createLogger(APP_NAME, config.wired.debug);
  if (config.wired.tls.insecure) logger.warn("TLS certificate verification is disabled (WIRED_TLS_INSECURE=1)");
  if (hostFallbackNote) logger.warn(hostFallbackNote);
  if (needsFingerprint) {
    const server = `${config.wired.host}:${config.wired.port}`;
    if (probedFingerprint) {
      logger.warn("TLS fingerprint not configured", {
        server,
        fingerprint: `sha256:${probedFingerprint}`,
        set: `WIRED_TLS_FINGERPRINT=sha256:${probedFingerprint}`,
        hint: "Add this line to .env and restart the bot.",
      });
    } else {
      logger.warn("TLS fingerprint not configured and server certificate could not be read", {
        server,
        error: fingerprintProbeError ?? "unknown error",
        hint: isLoopbackHost(config.wired.host)
          ? "Inside Docker, localhost is the container itself; set WIRED_SERVER_URL to host.docker.internal or the Wired server host."
          : "Check WIRED_SERVER_URL and that the Wired server is reachable from this container.",
      });
    }
  }
  logger.info("starting", {
    mode,
    server: `${config.wired.host}:${config.wired.port}`,
    stateDb: mode === "run" ? config.stateDb : ":memory:",
    icon: Boolean(config.icon),
    allowWrite: config.allowWrite,
    allowNews: config.allowNews,
  });

  if (mode === "stream-demo") {
    const text = parsed.text ?? "wired-bot stream demo: coalesced edits with a shared Wired edit cadence.";
    try {
      await runStreamDemo(config, text, parsed.cleanup, logger);
      process.exit(0);
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    }
  }

  const client = new WiredClient(config.wired, { name: APP_NAME, version: APP_VERSION });
  const port = createWiredPort(client);
  const state = new BotState(mode === "run" ? config.stateDb : ":memory:", config.context.maxMessages);
  const bot = new WiredBot({
    config,
    mode,
    state,
    port,
    logger,
    callLlm: mode === "dry-run" && parsed.callLlm,
    client,
  });
  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void bot.stop();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  try {
    await bot.start();
  } catch (error) {
    logger.error("bot stopped with error", {
      code: error instanceof WiredError ? error.code : undefined,
      message: error instanceof Error ? error.message : String(error),
    });
    process.exitCode = 1;
  } finally {
    await bot.stop();
    state.close();
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
});
