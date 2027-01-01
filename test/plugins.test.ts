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
import { buildMemeUrl } from "../src/plugins/memegen.ts";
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
    return name === "pictures" ? this.pictures : name === "change" || name === "entries" || name === "boards";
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
    return { accepted: true, conversation, id: this.writeBoardId };
  }

  writeBoardId: string | undefined = "board-1";
  boardId = "42";
  createBoardId: string | undefined = "42";
  createBoardBoard = true;
  boardsList: Array<{ id: string; name: string; about?: string }> = [];

  async boards(): Promise<Array<{ id: string; name: string; about?: string }>> {
    this.calls.push({ op: "boards" });
    return this.boardsList;
  }

  async createBoard(name: string, attributes: OutgoingAttribute[]): Promise<{ id?: string; board?: { id: string; name: string; about?: string } }> {
    this.calls.push({ op: "createBoard", name, attributes });
    const about = attributes.find(([key]) => key === "about")?.[1];
    return {
      ...(this.createBoardId !== undefined ? { id: this.createBoardId } : {}),
      ...(this.createBoardBoard
        ? { board: { id: this.createBoardId ?? this.boardId, name, ...(about !== undefined ? { about } : {}) } }
        : {}),
    };
  }

  async editBoard(id: string, attributes: OutgoingAttribute[]): Promise<{ board?: { id: string; name: string; about?: string } }> {
    this.calls.push({ op: "editBoard", id, attributes });
    return { board: { id, name: "edited" } };
  }

  async entries(
    conversation: string,
    options?: { after?: string; before?: string; limit?: number; sort?: string },
  ): Promise<{
    conversation: string;
    entries: Array<{
      id: string;
      text: string;
      time?: string;
      nick?: string;
      login?: string;
      edited?: string;
      deleted?: boolean;
      reply?: string;
    }>;
    more: boolean;
  }> {
    this.calls.push({ op: "entries", conversation, options });
    return { conversation, entries: this.boardEntries, more: this.entriesMore };
  }

  entriesMore = false;
  boardEntries: Array<{
    id: string;
    text: string;
    time?: string;
    nick?: string;
    login?: string;
    edited?: string;
    deleted?: boolean;
    reply?: string;
  }> = [];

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

describe("built-in demo plugins", () => {
  test("help lists commands and plugin metadata", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugin-data-"));
    const client = new FakePluginClient();
    const { host } = makeHost({ BOT_DATA_DIR: dir, BOT_PLUGINS: "help,dice" }, client);
    try {
      await host.load();
      expect(await host.dispatchMessage(chatEvent("!help"))).toBe(true);
      expect(client.calls[0]?.text).toContain("!roll");
      expect(client.calls[0]?.text).toContain("!calc");
      expect(client.calls[0]?.text).toContain("Loaded plugins: dice, help");

      expect(await host.dispatchMessage(chatEvent("!help roll"))).toBe(true);
      expect(client.calls[1]?.text).toContain("Roll dice");
      expect(client.calls[1]?.text).toContain("Plugin: dice");
    } finally {
      await host.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("dice evaluates dice and arithmetic without eval", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugin-data-"));
    const client = new FakePluginClient();
    const { host } = makeHost({ BOT_DATA_DIR: dir, BOT_PLUGINS: "dice" }, client);
    try {
      await host.load();
      expect(await host.dispatchMessage(chatEvent("!roll 2d1+3"))).toBe(true);
      expect(client.calls[0]?.text).toBe("🎲 2d1+3 = 5 (rolled: 1, 1)");
      expect(await host.dispatchMessage(chatEvent("!calc 2*(3+4)"))).toBe(true);
      expect(client.calls[1]?.text).toBe("2*(3+4) = 14");
      expect(await host.dispatchMessage(chatEvent("!calc 1/0"))).toBe(true);
      expect(client.calls[2]?.text).toContain("Division by zero");
      expect(await host.dispatchMessage(chatEvent("!roll calc"))).toBe(true);
      expect(client.calls[3]?.text).toContain("Invalid dice expression");
    } finally {
      await host.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("karma tracks passive increments, queries, and admin reset", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugin-data-"));
    const client = new FakePluginClient();
    const { host } = makeHost({ BOT_DATA_DIR: dir, BOT_PLUGINS: "karma" }, client);
    const adminEvent = (text: string) =>
      chatEvent(text, {
        sender: { uid: 10, login: "admin", nick: "Admin", admin: true },
      });
    try {
      await host.load();
      expect(await host.dispatchMessage(chatEvent("alice++"))).toBe(true);
      expect(client.calls[0]?.text).toBe("alice: 1");
      expect(await host.dispatchMessage(chatEvent("alice++"))).toBe(true);
      expect(client.calls[1]?.text).toBe("alice: 2");
      expect(await host.dispatchMessage(chatEvent("@alice--"))).toBe(true);
      expect(client.calls[2]?.text).toBe("alice: 1");
      expect(await host.dispatchMessage(chatEvent("user++"))).toBe(true);
      expect(client.calls[3]?.text).toContain("cannot change your own karma");
      expect(await host.dispatchMessage(chatEvent("!karma alice"))).toBe(true);
      expect(client.calls[4]?.text).toBe("alice: 1");
      expect(await host.dispatchMessage(adminEvent("!karma reset alice"))).toBe(true);
      expect(client.calls[5]?.text).toBe("Karma reset for alice.");
      expect(await host.dispatchMessage(chatEvent("!karma alice"))).toBe(true);
      expect(client.calls[6]?.text).toBe("alice: 0");
      expect(await host.dispatchMessage(chatEvent("!karma reset alice"))).toBe(true);
      expect(client.calls[7]?.text).toContain("permission");
    } finally {
      await host.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reminder creates, lists, and cancels persisted reminders", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugin-data-"));
    const client = new FakePluginClient();
    const { host } = makeHost({ BOT_DATA_DIR: dir, BOT_PLUGINS: "reminder" }, client);
    try {
      await host.load();
      expect(await host.dispatchMessage(chatEvent("!remind 1h check build"))).toBe(true);
      const created = typeof client.calls[0]?.text === "string" ? client.calls[0].text : "";
      expect(created).toContain("Reminder set");
      const id = /\(([a-z0-9]{8})\)/.exec(created)?.[1];
      expect(id).toBeDefined();
      expect(await host.dispatchMessage(chatEvent("!reminders"))).toBe(true);
      expect(client.calls[1]?.text).toContain("check build");
      expect(await host.dispatchMessage(chatEvent(`!remind cancel ${id}`))).toBe(true);
      expect(client.calls[2]?.text).toContain("cancelled");
      expect(await host.dispatchMessage(chatEvent("!reminders"))).toBe(true);
      expect(client.calls[3]?.text).toBe("No upcoming reminders.");
    } finally {
      await host.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("memegen builds URLs, validates, and posts image bytes", async () => {
    expect(buildMemeUrl("drake", "hello world", "boom")).toBe(
      "https://api.memegen.link/images/drake/hello_world/boom.png",
    );
    expect(() => buildMemeUrl("../bad", "a", "b")).toThrow();

    const dir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugin-data-"));
    const client = new FakePluginClient();
    const { host } = makeHost({ BOT_DATA_DIR: dir, BOT_PLUGINS: "memegen" }, client);
    const originalFetch = globalThis.fetch;
    const requested: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      requested.push(String(input));
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
      return new Response(png, { status: 200, headers: { "content-type": "image/png", "content-length": String(png.length) } });
    }) as typeof fetch;
    try {
      await host.load();
      expect(await host.dispatchMessage(chatEvent("!meme drake top;bottom"))).toBe(true);
      expect(requested).toEqual(["https://api.memegen.link/images/drake/top/bottom.png"]);
      const attach = client.calls.find((call) => call.op === "attachPicture");
      expect(attach).toMatchObject({ op: "attachPicture", name: "drake.png", bytes: 11 });
      expect(client.calls.some((call) => call.op === "sendChat" && call.text === "")).toBe(true);
      expect(await host.dispatchMessage(chatEvent("!meme"))).toBe(true);
      expect(client.calls.at(-1)?.op).toBe("sendChat");
    } finally {
      globalThis.fetch = originalFetch;
      await host.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("plugin discovery and catalog", () => {
  test("catalog reports built-ins, external overrides, manifests, and invalid entries", async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugin-data-"));
    const pluginsDir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugins-"));
    writeFileSync(
      path.join(pluginsDir, "custom.ts"),
      `export default {
        name: "custom",
        version: "1.0.0",
        description: "From module",
        setup(ctx) {
          ctx.command("ping", async (_inv, event) => {
            await ctx.actions.reply(event, "pong");
          }, { description: "Reply pong" });
        },
      };`,
    );
    writeFileSync(
      path.join(pluginsDir, "custom.json"),
      JSON.stringify({ name: "custom", version: "2.0.0", description: "From manifest" }),
    );
    writeFileSync(path.join(pluginsDir, "not-plugin.ts"), `export default { name: "not-plugin" };`);
    const client = new FakePluginClient();
    const { host } = makeHost(
      { BOT_DATA_DIR: dataDir, BOT_PLUGINS: "custom", BOT_PLUGINS_DIR: pluginsDir },
      client,
    );
    try {
      await host.load();
      const catalog = await host.getCatalog(["custom", "missing"]);
      const custom = catalog.find((entry) => entry.name === "custom");
      expect(custom).toMatchObject({
        valid: true,
        builtin: false,
        enabled: true,
        loaded: true,
        version: "2.0.0",
        description: "From manifest",
      });
      expect(custom?.commands).toEqual([
        { name: "ping", plugin: "custom", adminOnly: false, description: "Reply pong" },
      ]);
      expect(catalog.find((entry) => entry.name === "echo")).toMatchObject({
        valid: true,
        builtin: true,
        enabled: false,
        loaded: false,
      });
      expect(catalog.find((entry) => entry.name === "missing")).toMatchObject({
        valid: false,
        enabled: true,
        loaded: false,
      });
      expect(catalog.find((entry) => entry.name === "not-plugin")).toMatchObject({ valid: false });
    } finally {
      await host.dispose();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(pluginsDir, { recursive: true, force: true });
    }
  });
});

describe("plugin board actions and formatting", () => {
  const boardPlugin = `
    export default {
      name: "boards",
      setup(ctx) {
        ctx.command("board", async (_inv, event) => {
          const created = await ctx.actions.createBoard("Releases wired", [["about", "marker"]]);
          const boardId = created.id ?? "dry";
          const edited = await ctx.actions.editBoard(boardId, [["about", "updated-marker"]]);
          const written = await ctx.actions.writeBoard("b" + boardId, "hello", {
            attributes: [["title", "Hello"]],
          });
          const formatted = ctx.formatMarkdown("See [release](https://example.com/r) and **now**");
          const styled = await ctx.actions.writeBoard("b" + boardId, formatted.text, {
            attributes: formatted.attributes,
          });
          await ctx.actions.reply(event, JSON.stringify({
            created,
            edited: edited.board !== undefined,
            written,
            formatted,
            styled,
          }));
        });
        ctx.command("fallback", async (_inv, event) => {
          const written = await ctx.actions.writeBoard("b42", "fallback text");
          await ctx.actions.reply(event, JSON.stringify(written));
        });
        ctx.command("fallbackboard", async (_inv, event) => {
          const created = await ctx.actions.createBoard("Fallback", [["about", "fallback-marker"]]);
          await ctx.actions.reply(event, JSON.stringify(created));
        });
        ctx.command("badboard", async (_inv, event) => {
          try {
            await ctx.actions.createBoard("Bad", [["bogus", "1"]]);
          } catch (err) {
            const code = String(err && err.code);
            const message = String(err && err.message);
            ctx.logger.info("badboard rejected", { code, error: message });
            await ctx.actions.reply(event, code + ":" + message);
          }
        });
      },
    };
  `;

  test("createBoard, editBoard, writeBoard and formatMarkdown are exposed through actions", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugin-data-"));
    const pluginsDir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugins-"));
    writeFileSync(path.join(pluginsDir, "boards.ts"), boardPlugin);
    const client = new FakePluginClient();
    const { host } = makeHost(
      { BOT_DATA_DIR: dir, BOT_PLUGINS: "boards", BOT_PLUGINS_DIR: pluginsDir },
      client,
    );
    try {
      await host.load();
      expect(await host.dispatchMessage(chatEvent("!board"))).toBe(true);
      expect(client.calls.find((call) => call.op === "createBoard")).toMatchObject({
        op: "createBoard",
        name: "Releases wired",
        attributes: [["about", "marker"]],
      });
      expect(client.calls.find((call) => call.op === "editBoard")).toMatchObject({
        op: "editBoard",
        id: "42",
        attributes: [["about", "updated-marker"]],
      });
      expect(client.calls.find((call) => call.op === "writeBoard")).toMatchObject({
        op: "writeBoard",
        conversation: "b42",
        text: "hello",
        attributes: [["title", "Hello"]],
      });
      const reply = client.calls.find((call) => call.op === "sendChat" && typeof call.text === "string" && String(call.text).startsWith("{"));
      const payload = JSON.parse(String(reply?.text));
      expect(payload.created).toEqual({ id: "42", board: { id: "42", name: "Releases wired", about: "marker" } });
      expect(payload.edited).toBe(true);
      expect(payload.written).toEqual({ id: "board-1" });
      expect(payload.formatted.text).toBe("See release and now");
      expect(payload.formatted.attributes).toEqual([
        ["style", expect.stringContaining("link:4,7:https://example.com/r")],
      ]);
      expect(String(payload.formatted.attributes[0][1])).toContain("bold:16,3");
      expect(payload.styled).toEqual({ id: "board-1" });
    } finally {
      await host.dispose();
      rmSync(dir, { recursive: true, force: true });
      rmSync(pluginsDir, { recursive: true, force: true });
    }
  });

  test("writeBoard resolves a missing entry id from recent board entries", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugin-data-"));
    const pluginsDir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugins-"));
    writeFileSync(path.join(pluginsDir, "boards.ts"), boardPlugin);
    const client = new FakePluginClient();
    client.writeBoardId = undefined;
    client.boardEntries = [{ id: "99", text: "fallback text" }];
    const { host } = makeHost(
      { BOT_DATA_DIR: dir, BOT_PLUGINS: "boards", BOT_PLUGINS_DIR: pluginsDir },
      client,
    );
    try {
      await host.load();
      await host.dispatchMessage(chatEvent("!fallback"));
      expect(client.calls.some((call) => call.op === "entries")).toBe(true);
      const reply = client.calls.find((call) => call.op === "sendChat" && String(call.text).includes("99"));
      expect(reply?.text).toBe('{"id":"99"}');
    } finally {
      await host.dispose();
      rmSync(dir, { recursive: true, force: true });
      rmSync(pluginsDir, { recursive: true, force: true });
    }
  });

  test("createBoard resolves a missing board id from the board list", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugin-data-"));
    const pluginsDir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugins-"));
    writeFileSync(path.join(pluginsDir, "boards.ts"), boardPlugin);
    const client = new FakePluginClient();
    client.createBoardId = undefined;
    client.createBoardBoard = false;
    client.boardsList = [{ id: "77", name: "Fallback", about: "fallback-marker" }];
    const { host } = makeHost(
      { BOT_DATA_DIR: dir, BOT_PLUGINS: "boards", BOT_PLUGINS_DIR: pluginsDir },
      client,
    );
    try {
      await host.load();
      await host.dispatchMessage(chatEvent("!fallbackboard"));
      const reply = client.calls.find((call) => call.op === "sendChat" && String(call.text).includes('"77"'));
      expect(reply?.text).toBe('{"id":"77","board":{"id":"77","name":"Fallback","about":"fallback-marker"}}');
    } finally {
      await host.dispose();
      rmSync(dir, { recursive: true, force: true });
      rmSync(pluginsDir, { recursive: true, force: true });
    }
  });

  test("board actions validate attributes and honor dry-run", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugin-data-"));
    const pluginsDir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugins-"));
    writeFileSync(path.join(pluginsDir, "boards.ts"), boardPlugin);
    const client = new FakePluginClient();
    const lines: string[] = [];
    const dry = makeHost(
      { BOT_DATA_DIR: dir, BOT_PLUGINS: "boards", BOT_PLUGINS_DIR: pluginsDir },
      client,
      "dry-run",
      lines,
    );
    try {
      await dry.host.load();
      await dry.host.dispatchMessage(chatEvent("!board"));
      expect(client.calls.filter((call) => call.op === "writeBoard" || call.op === "createBoard" || call.op === "editBoard")).toHaveLength(0);
      expect(lines.some((line) => line.includes("plugin dry-run would write") && line.includes("createBoard"))).toBe(true);
      expect(lines.some((line) => line.includes("plugin dry-run would write") && line.includes("editBoard"))).toBe(true);

      await dry.host.dispatchMessage(chatEvent("!badboard"));
      expect(lines.some((line) => line.includes("Unsupported board attribute: bogus"))).toBe(true);
    } finally {
      await dry.host.dispose();
      rmSync(dir, { recursive: true, force: true });
      rmSync(pluginsDir, { recursive: true, force: true });
    }
  });
});

 describe("plugin observers and entry reads", () => {
  test("observers run for non-command messages even when an earlier plugin consumes them", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugin-data-"));
    const pluginsDir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugins-"));
    writeFileSync(
      path.join(pluginsDir, "consumer.ts"),
      `export default {
        name: "consumer",
        setup(ctx) {
          ctx.on("message", async () => true);
        },
      };`,
    );
    writeFileSync(
      path.join(pluginsDir, "observer.ts"),
      `export default {
        name: "observer",
        setup(ctx) {
          ctx.observe("message", async (event) => {
            if (event.chatId !== undefined) {
              await ctx.actions.sendChat(event.chatId, "observed: " + event.text);
            }
          });
        },
      };`,
    );
    const client = new FakePluginClient();
    const { host } = makeHost(
      { BOT_DATA_DIR: dir, BOT_PLUGINS: "consumer,observer,help", BOT_PLUGINS_DIR: pluginsDir },
      client,
    );
    try {
      await host.load();
      expect(await host.dispatchMessage(chatEvent("hello"))).toBe(true);
      expect(client.calls.some((call) => call.op === "sendChat" && call.text === "observed: hello")).toBe(true);

      expect(await host.dispatchMessage(chatEvent("!help"))).toBe(true);
      expect(client.calls.filter((call) => call.op === "sendChat" && String(call.text).startsWith("observed:")).length).toBe(1);
    } finally {
      await host.dispose();
      rmSync(dir, { recursive: true, force: true });
      rmSync(pluginsDir, { recursive: true, force: true });
    }
  });

  test("readEntries is scoped to the event conversation, sanitized, and validates options", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugin-data-"));
    const pluginsDir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugins-"));
    writeFileSync(
      path.join(pluginsDir, "reader.ts"),
      `export default {
        name: "reader",
        setup(ctx) {
          ctx.command("read", async (_inv, event) => {
            const page = await ctx.actions.readEntries(event, { after: "10", limit: 2 });
            await ctx.actions.reply(event, JSON.stringify(page));
          });
          ctx.command("badread", async (_inv, event) => {
            try {
              await ctx.actions.readEntries(event, { limit: 0 });
            } catch (error) {
              await ctx.actions.reply(event, String(error && error.code));
            }
          });
        },
      };`,
    );
    const client = new FakePluginClient();
    const { host } = makeHost(
      { BOT_DATA_DIR: dir, BOT_PLUGINS: "reader", BOT_PLUGINS_DIR: pluginsDir },
      client,
    );
    try {
      await host.load();
      client.boardEntries = [
        { id: "11", time: "t11", nick: "Other", login: "other", text: "hello" },
        { id: "12", time: "t12", nick: "Bot", login: "bot", text: "bot reply" },
        { id: "13", time: "t13", nick: "User", login: "user", text: "mine", edited: "t14" },
      ];
      client.entriesMore = true;
      expect(await host.dispatchMessage(chatEvent("!read", { entryId: "14" }))).toBe(true);
      expect(client.calls.find((call) => call.op === "entries")).toMatchObject({
        conversation: "c1",
        options: { after: "10", limit: 2 },
      });
      const reply = client.calls.find((call) => call.op === "sendChat");
      const page = JSON.parse(String(reply?.text));
      expect(page.more).toBe(true);
      expect(page.entries).toEqual([
        { id: "11", time: "t11", nick: "Other", text: "hello", self: false, fromYou: false },
        { id: "12", time: "t12", nick: "Bot", text: "bot reply", self: true, fromYou: false },
        { id: "13", time: "t13", nick: "User", text: "mine", edited: "t14", self: false, fromYou: true },
      ]);
      expect(JSON.stringify(page.entries)).not.toContain("login");

      expect(await host.dispatchMessage(chatEvent("!badread", { entryId: "15" }))).toBe(true);
      expect(client.calls.at(-1)?.text).toBe("INVALID_ARGUMENT");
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
    expect(config.plugins.entriesBudget).toBe(30);
    const defaultConfig = makeConfig({ BOT_PLUGINS: undefined as unknown as string });
    expect(defaultConfig.plugins.enabled).toEqual(["echo"]);
    expect(defaultConfig.plugins.commandPrefix).toBe("!");
    expect(defaultConfig.dataDir).toContain("data");
    expect(makeConfig({ BOT_PLUGIN_ENTRIES_BUDGET: "7" }).plugins.entriesBudget).toBe(7);

    expect(() => makeConfig({ BOT_PLUGINS: "../bad" })).toThrow();
    expect(() => makeConfig({ BOT_COMMAND_PREFIX: "" })).toThrow();
    expect(() => makeConfig({ BOT_COMMAND_PREFIX: "! bad" })).toThrow();
  });
});
