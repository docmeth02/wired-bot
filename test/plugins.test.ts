import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WiredError, type HubEvent, type OutgoingAttribute, type WiredClient } from "@wired/client";
import { WindowBudget, createBudgets, systemClock } from "../src/budget.ts";
import type { BotConfig } from "../src/config.ts";
import { createLogger } from "../src/log.ts";
import type { PluginMessageEvent } from "../src/plugin.ts";
import { PluginHost } from "../src/plugin-host.ts";
import { FakeClock, makeConfig } from "./helpers.ts";

interface ClientCall {
  op: string;
  [key: string]: unknown;
}

class FakePluginClient {
  calls: ClientCall[] = [];
  pictures = true;
  changeVersion = 2;
  nextPicture = 101;

  hasCapability(name: string): boolean {
    return name === "pictures" ? this.pictures : name === "change" || name === "entries";
  }

  hasCapabilityVersion(name: string, version: number): boolean {
    if (name === "change") return this.changeVersion >= version;
    return false;
  }

  async sendChat(chatId: number, text: string, kind: "say" | "me", attributes: OutgoingAttribute[]): Promise<{ accepted: boolean; id?: string }> {
    this.calls.push({ op: "sendChat", chatId, text, kind, attributes });
    return { accepted: true, id: "sent-1" };
  }

  async sendPrivate(userId: number, text: string, attributes: OutgoingAttribute[]): Promise<{ accepted: boolean }> {
    this.calls.push({ op: "sendPrivate", userId, text, attributes });
    return { accepted: true };
  }

  async writeBoard(conversation: string, text: string, attributes: OutgoingAttribute[]): Promise<{ accepted: boolean; conversation: string; id?: string }> {
    this.calls.push({ op: "writeBoard", conversation, text, attributes });
    return { accepted: true, conversation, id: "board-1" };
  }

  async attachPicture(name: string, data: Buffer): Promise<{ picture: string; type: string; size: number; name: string }> {
    this.calls.push({ op: "attachPicture", name, bytes: data.length });
    const picture = String(this.nextPicture++);
    return { picture, type: "png", size: data.length, name };
  }

  async getPicture(id: string | number): Promise<{ picture: { picture: string; hash: string }; bytes: Buffer }> {
    this.calls.push({ op: "getPicture", id });
    return { picture: { picture: String(id), hash: "hash" }, bytes: Buffer.from([1, 2, 3]) };
  }

  async editEntry(entryId: string | number, text: string, attributes: OutgoingAttribute[]): Promise<void> {
    this.calls.push({ op: "editEntry", entryId, text, attributes });
  }

  async deleteEntry(entryId: string | number): Promise<void> {
    this.calls.push({ op: "deleteEntry", entryId });
  }

  async react(entryId: string | number, emoji: string, add: boolean): Promise<void> {
    this.calls.push({ op: "react", entryId, emoji, add });
  }
}

function rawEvent(type = "chat"): HubEvent {
  return { seq: 1, at: "2026-12-29T00:00:00.000Z", type, chat: 1, user: 5, message: "!echo hi", id: "10", time: "t1" };
}

function chatEvent(text: string, extra: Partial<PluginMessageEvent> = {}): PluginMessageEvent {
  return {
    source: "chat",
    conversation: "c1",
    chatId: 1,
    entryId: "10",
    sender: { uid: 5, login: "user", nick: "User", admin: false },
    text,
    isEdit: false,
    time: "t1",
    pictures: [],
    raw: rawEvent(),
    ...extra,
  };
}

function makeHost(
  overrides: Record<string, string>,
  client: FakePluginClient,
  mode: "run" | "dry-run" = "run",
  lines?: string[],
) {
  const config: BotConfig = makeConfig({
    BOT_PLUGINS: "echo",
    BOT_DATA_DIR: overrides.BOT_DATA_DIR ?? mkdtempSync(path.join(tmpdir(), "wired-bot-plugin-data-")),
    ...overrides,
  });
  const logger = createLogger("test", true, (line) => lines?.push(line));
  const host = new PluginHost({
    config,
    mode,
    client: client as unknown as WiredClient,
    budgets: createBudgets(config, new FakeClock()),
    logger,
  });
  return { host, config };
}

describe("plugin host", () => {
  test("built-in echo consumes !echo and replies in the same chat", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugin-data-"));
    const client = new FakePluginClient();
    const { host } = makeHost({ BOT_DATA_DIR: dir }, client);
    try {
      await host.load();
      expect(await host.dispatchMessage(chatEvent("!echo hello world"))).toBe(true);
      expect(client.calls).toHaveLength(1);
      expect(client.calls[0]).toMatchObject({
        op: "sendChat",
        chatId: 1,
        text: "hello world",
        kind: "say",
      });
      expect(client.calls[0]?.attributes).toEqual([["reply", "10"]]);

      expect(await host.dispatchMessage(chatEvent("!echo", { entryId: "11" }))).toBe(true);
      expect(client.calls[1]).toMatchObject({
        op: "sendChat",
        chatId: 1,
        text: "Usage: !echo <text>",
      });
    } finally {
      await host.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("non-commands are not consumed and commands are case-insensitive", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugin-data-"));
    const client = new FakePluginClient();
    const { host } = makeHost({ BOT_DATA_DIR: dir }, client);
    try {
      await host.load();
      expect(await host.dispatchMessage(chatEvent("hello"))).toBe(false);
      expect(await host.dispatchMessage(chatEvent("!ECHO case"))).toBe(true);
      expect(client.calls).toHaveLength(1);
      expect(client.calls[0]?.text).toBe("case");
    } finally {
      await host.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("missing plugin aborts startup", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugin-data-"));
    const client = new FakePluginClient();
    const { host } = makeHost({ BOT_DATA_DIR: dir, BOT_PLUGINS: "missing" }, client);
    try {
      await expect(host.load()).rejects.toBeInstanceOf(WiredError);
    } finally {
      await host.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("dry-run validates without uploading or sending", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugin-data-"));
    const pluginsDir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugins-"));
    writeFileSync(
      path.join(pluginsDir, "pics.ts"),
      `export default {
        name: "pics",
        setup(ctx) {
          ctx.command("pics", async (_inv, event) => {
            await ctx.actions.reply(event, "", { pictures: [
              { name: "one.png", data: Buffer.from([1, 2, 3]) },
              { name: "two.jpg", data: Buffer.from([4, 5]) },
            ] });
          });
        },
      };`,
    );
    const client = new FakePluginClient();
    const lines: string[] = [];
    const { host } = makeHost(
      { BOT_DATA_DIR: dir, BOT_PLUGINS: "pics", BOT_PLUGINS_DIR: pluginsDir },
      client,
      "dry-run",
      lines,
    );
    try {
      await host.load();
      expect(await host.dispatchMessage(chatEvent("!pics"))).toBe(true);
      expect(client.calls).toHaveLength(0);
      expect(lines.some((line) => line.includes("plugin dry-run would write"))).toBe(true);
    } finally {
      await host.dispose();
      rmSync(dir, { recursive: true, force: true });
      rmSync(pluginsDir, { recursive: true, force: true });
    }
  });

  test("external plugin can attach pictures and sends one pictures attribute", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugin-data-"));
    const pluginsDir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugins-"));
    writeFileSync(
      path.join(pluginsDir, "pics.ts"),
      `export default {
        name: "pics",
        setup(ctx) {
          ctx.command("pics", async (_inv, event) => {
            await ctx.actions.reply(event, "", { pictures: [
              { name: "one.png", data: Buffer.from([1, 2, 3]) },
              { name: "two.jpg", data: Buffer.from([4, 5]) },
            ] });
          });
          ctx.command("mepics", async (_inv, event) => {
            await ctx.actions.reply(event, "", { kind: "me", pictures: [
              { name: "no.png", data: Buffer.from([1]) },
            ] });
          });
        },
      };`,
    );
    const client = new FakePluginClient();
    const { host } = makeHost(
      { BOT_DATA_DIR: dir, BOT_PLUGINS: "pics", BOT_PLUGINS_DIR: pluginsDir },
      client,
    );
    try {
      await host.load();
      expect(await host.dispatchMessage(chatEvent("!pics"))).toBe(true);
      expect(client.calls.filter((call) => call.op === "attachPicture")).toHaveLength(2);
      const sent = client.calls.find((call) => call.op === "sendChat");
      expect(sent).toMatchObject({ text: "", kind: "say" });
      expect(sent?.attributes).toEqual([
        ["reply", "10"],
        ["pictures", "101\x1d102"],
      ]);

      client.calls.length = 0;
      expect(await host.dispatchMessage(chatEvent("!mepics"))).toBe(true);
      expect(client.calls).toHaveLength(1);
      expect(client.calls[0]).toMatchObject({
        op: "sendChat",
        text: "Command failed. Check the bot logs for details.",
      });
    } finally {
      await host.dispose();
      rmSync(dir, { recursive: true, force: true });
      rmSync(pluginsDir, { recursive: true, force: true });
    }
  });

  test("adminOnly commands reject non-admins and allow admins", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugin-data-"));
    const pluginsDir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugins-"));
    writeFileSync(
      path.join(pluginsDir, "secret.ts"),
      `export default {
        name: "secret",
        setup(ctx) {
          ctx.command("secret", async (_inv, event) => {
            await ctx.actions.reply(event, "done");
          }, { adminOnly: true });
        },
      };`,
    );
    const client = new FakePluginClient();
    const { host } = makeHost(
      { BOT_DATA_DIR: dir, BOT_PLUGINS: "secret", BOT_PLUGINS_DIR: pluginsDir },
      client,
    );
    try {
      await host.load();
      expect(await host.dispatchMessage(chatEvent("!secret"))).toBe(true);
      expect(client.calls).toHaveLength(1);
      expect(client.calls[0]).toMatchObject({
        op: "sendChat",
        text: "You do not have permission to use this command.",
      });
      client.calls.length = 0;
      expect(
        await host.dispatchMessage(
          chatEvent("!secret", { sender: { uid: 10, login: "admin", nick: "Admin", admin: true } }),
        ),
      ).toBe(true);
      expect(client.calls).toHaveLength(1);
      expect(client.calls[0]).toMatchObject({ op: "sendChat", text: "done" });
    } finally {
      await host.dispose();
      rmSync(dir, { recursive: true, force: true });
      rmSync(pluginsDir, { recursive: true, force: true });
    }
  });

  test("a handler timeout aborts in-flight plugin work and keeps dispatching", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugin-data-"));
    const pluginsDir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugins-"));
    writeFileSync(
      path.join(pluginsDir, "hang.ts"),
      `export default {
        name: "hang",
        setup(ctx) {
          ctx.command("hang", async () => {
            await new Promise(() => {});
          });
        },
      };`,
    );
    const client = new FakePluginClient();
    const lines: string[] = [];
    const { host } = makeHost(
      { BOT_DATA_DIR: dir, BOT_PLUGINS: "hang", BOT_PLUGINS_DIR: pluginsDir, BOT_PLUGIN_TIMEOUT_MS: "25" },
      client,
      "run",
      lines,
    );
    try {
      await host.load();
      const started = Date.now();
      expect(await host.dispatchMessage(chatEvent("!hang"))).toBe(true);
      expect(Date.now() - started).toBeLessThan(1000);
      expect(client.calls).toHaveLength(1);
      expect(client.calls[0]).toMatchObject({
        op: "sendChat",
        text: "Command failed. Check the bot logs for details.",
      });
      expect(lines.some((line) => line.includes("Plugin command:hang timed out"))).toBe(true);
    } finally {
      await host.dispose();
      rmSync(dir, { recursive: true, force: true });
      rmSync(pluginsDir, { recursive: true, force: true });
    }
  });

  test("budget waits abort when the plugin timeout fires", async () => {
    const budget = new WindowBudget(1, 60_000, systemClock);
    expect(budget.take()).toBe(true);
    const controller = new AbortController();
    const wait = budget.acquire(controller.signal);
    const started = Date.now();
    controller.abort(new WiredError("PLUGIN_TIMEOUT", "Plugin command:blocked timed out after 20ms"));
    await expect(wait).rejects.toMatchObject({ code: "PLUGIN_TIMEOUT" });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test("a failing plugin handler is isolated and later handlers still run", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugin-data-"));
    const pluginsDir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugins-"));
    writeFileSync(
      path.join(pluginsDir, "broken.ts"),
      `export default {
        name: "broken",
        setup(ctx) {
          ctx.on("message", () => { throw new Error("boom"); });
        },
      };`,
    );
    writeFileSync(
      path.join(pluginsDir, "ping.ts"),
      `export default {
        name: "ping",
        setup(ctx) {
          ctx.on("message", async (event) => {
            if (event.text === "ping") {
              await ctx.actions.reply(event, "pong");
              return true;
            }
            return false;
          });
        },
      };`,
    );
    const client = new FakePluginClient();
    const lines: string[] = [];
    const { host } = makeHost(
      { BOT_DATA_DIR: dir, BOT_PLUGINS: "broken,ping", BOT_PLUGINS_DIR: pluginsDir },
      client,
      "run",
      lines,
    );
    try {
      await host.load();
      expect(await host.dispatchMessage(chatEvent("ping"))).toBe(true);
      expect(client.calls.some((call) => call.op === "sendChat" && call.text === "pong")).toBe(true);
      expect(lines.some((line) => line.includes("plugin handler failed"))).toBe(true);
    } finally {
      await host.dispose();
      rmSync(dir, { recursive: true, force: true });
      rmSync(pluginsDir, { recursive: true, force: true });
    }
  });
});

describe("plugin config", () => {
  test("defaults to echo and parses plugin settings", () => {
    const config = makeConfig({});
    expect(config.plugins.enabled).toEqual([]);
    const defaultConfig = makeConfig({ BOT_PLUGINS: undefined as unknown as string });
    expect(defaultConfig.plugins.enabled).toEqual(["echo"]);
    expect(defaultConfig.plugins.commandPrefix).toBe("!");
    expect(defaultConfig.dataDir).toContain("data");

    expect(() => makeConfig({ BOT_PLUGINS: "../bad" })).toThrow();
    expect(() => makeConfig({ BOT_COMMAND_PREFIX: "" })).toThrow();
    expect(() => makeConfig({ BOT_COMMAND_PREFIX: "! bad" })).toThrow();
  });
});
