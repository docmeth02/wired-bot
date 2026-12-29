import { test } from "bun:test";
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import path from "node:path";
import { WiredClient } from "@wired/client";
import { loadBotConfig } from "../src/config.ts";
import { createWiredPort } from "../src/wired-port.ts";

async function canConnect(host: string, port: number, timeoutMs = 500): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const socket = createConnection({ host, port });
  const timer = setTimeout(() => {
    socket.destroy();
    resolve(false);
  }, timeoutMs);
  socket.once("connect", () => {
    clearTimeout(timer);
    socket.end();
    resolve(true);
  });
  socket.once("error", () => {
    clearTimeout(timer);
    socket.destroy();
    resolve(false);
  });
  return promise;
}

test(
  "local Wired 1.2 test server negotiates entries and change capabilities (read-only)",
  async () => {
    const projectRoot = process.cwd();
    const envFile = path.resolve(projectRoot, "../wired-mcp/.env2");
    if (!existsSync(envFile)) return;
    const config = loadBotConfig(
      { ...process.env, WIRED_ENV_FILE: envFile },
      { loadDotEnv: true, cwd: projectRoot },
    );
    const host = config.wired.host;
    if (!["localhost", "127.0.0.1", "::1"].includes(host)) {
      console.warn(`Skipping live test: configured test server host is not local (${host})`);
      return;
    }
    if (!(await canConnect(host, config.wired.port))) {
      console.warn("Skipping live test: local test server is not reachable");
      return;
    }
    const client = new WiredClient(config.wired, { name: "wired-bot-test", version: "0.1.0" });
    const port = createWiredPort(client);
    try {
      port.start();
      await port.waitUntilReady(10_000);
      if (!port.isExtended) {
        throw new Error("Expected Wired 1.2 extension negotiation (x1 draft=1)");
      }
      if (!port.hasCapability("entries") || !port.hasCapability("change")) {
        throw new Error("Expected entries and change capabilities from local Wired 1.2 server");
      }
      if (port.maxTextBytes < 1024) throw new Error("Unexpected max text limit");
      if (port.lineLimit < 1) throw new Error("Unexpected line limit");
    } finally {
      port.stop();
    }
  },
  15_000,
);
