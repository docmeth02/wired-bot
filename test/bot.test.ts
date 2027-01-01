import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  WiredError,
  type BoardInfo,
  type ChatInfo,
  type EventsOptions,
  type EntryInfo,
  type EventsResult,
  type HubEvent,
  type NewsItem,
  type UserInfo,
  type WiredClient,
} from "@wired/client";
import { WiredBot, type BotMode } from "../src/bot.ts";
import { createLogger } from "../src/log.ts";
import { getRuntimeSettings } from "../src/policy.ts";
import { BotState } from "../src/state.ts";
import { FakeClock, FakeRendererPort, makeConfig } from "./helpers.ts";

class FakeWiredPort extends FakeRendererPort {
  isReady = true;
  isExtended = true;
  selfUid: number | undefined = 100;
  caps = new Map<string, number>([
    ["entries", 1],
    ["change", 2],
    ["style", 1],
    ["boards", 1],
  ]);
  usersMap = new Map<number, UserInfo>();
  chatsMap = new Map<number, ChatInfo>();
  fenceCalls: Array<{ command: string; args: string[] }> = [];
  profilePatches: Array<{ nick?: string; status?: string; icon?: number; iconImageBase64?: string }> = [];
  stopped = false;
  private queue: HubEvent[] = [];
  private waiters: Array<{ resolve: (result: EventsResult) => void; reject: (error: Error) => void }> = [];
  private readonly chatSentWaiters: Array<{ count: number; resolve: () => void }> = [];
  private pendingGap?: { from: number; to: number };

  constructor() {
    super();
    this.chatsMap.set(1, { id: 1, members: new Set([100]) });
  }

  addUser(user: UserInfo): void {
    this.usersMap.set(user.id, user);
  }

  hasWaiter(): boolean {
    return this.waiters.length > 0;
  }

  rememberProfile(patch: { nick?: string; status?: string; icon?: number; iconImageBase64?: string }): void {
    this.profilePatches.push(patch);
  }

  waitForChatSent(): Promise<void> {
    return this.waitForChatCount(1);
  }

  waitForChatCount(count: number): Promise<void> {
    const sent = this.calls.filter((call) => call.op === "sendChat").length;
    if (sent >= count) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    this.chatSentWaiters.push({ count, resolve });
    return promise;
  }

  async sendChat(chatId: number, text: string, attributes: unknown): Promise<{ id?: string }> {
    const result = await super.sendChat(chatId, text, attributes);
    const sent = this.calls.filter((call) => call.op === "sendChat").length;
    for (let index = this.chatSentWaiters.length - 1; index >= 0; index--) {
      const waiter = this.chatSentWaiters[index];
      if (sent >= waiter.count) {
        this.chatSentWaiters.splice(index, 1);
        waiter.resolve();
      }
    }
    return result;
  }

  pushEvent(event: HubEvent): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ events: [event], next_cursor: event.seq, latest_cursor: event.seq });
    } else {
      this.queue.push(event);
    }
  }

  queueGap(from: number, to: number): void {
    this.pendingGap = { from, to };
  }

  async fence(command: string, args: string[] = []): Promise<void> {
    this.fenceCalls.push({ command, args: [...args] });
    const chatId = Number(args[0]);
    if (command === "JOIN" && Number.isFinite(chatId)) {
      this.chatsMap.set(chatId, { id: chatId, members: new Set([this.selfUid ?? 0]) });
    }
    if (command === "LEAVE" && Number.isFinite(chatId)) {
      this.chatsMap.delete(chatId);
    }
  }

  async news(): Promise<NewsItem[]> {
    return [];
  }

  async boards(): Promise<BoardInfo[]> {
    return [];
  }

  async who(chatId: number): Promise<UserInfo[]> {
    const chat = this.chatsMap.get(chatId);
    if (!chat) return [];
    return [...chat.members].map((id) => this.usersMap.get(id)).filter((user): user is UserInfo => user !== undefined);
  }

  getUser(id: number): UserInfo | undefined {
    return this.usersMap.get(id);
  }

  getUsers(): UserInfo[] {
    return [...this.usersMap.values()];
  }

  getChat(chatId: number): ChatInfo | undefined {
    return this.chatsMap.get(chatId);
  }

  isInChat(chatId: number): boolean {
    const chat = this.chatsMap.get(chatId);
    return chat !== undefined && this.selfUid !== undefined && chat.members.has(this.selfUid);
  }

  hasCapability(name: string): boolean {
    return this.caps.has(name);
  }

  hasCapabilityVersion(name: string, version: number): boolean {
    return (this.caps.get(name) ?? 0) >= version;
  }

  async events(options: EventsOptions): Promise<EventsResult> {
    if (this.stopped) throw new WiredError("CANCELLED", "cancelled");
    if (this.pendingGap) {
      const gap = this.pendingGap;
      this.pendingGap = undefined;
      return { events: [], next_cursor: gap.to, latest_cursor: gap.to, gap };
    }
    if (this.queue.length > 0) {
      const events = [...this.queue];
      this.queue.length = 0;
      const latest = events.at(-1)?.seq ?? 0;
      return { events, next_cursor: latest, latest_cursor: latest };
    }
    const { promise, resolve, reject } = Promise.withResolvers<EventsResult>();
    const waiter = { resolve, reject };
    this.waiters.push(waiter);
    const onAbort = (): void => {
      const index = this.waiters.indexOf(waiter);
      if (index >= 0) this.waiters.splice(index, 1);
      reject(new WiredError("CANCELLED", "cancelled"));
    };
    if (options.signal?.aborted) {
      onAbort();
    } else {
      options.signal?.addEventListener("abort", onAbort, { once: true });
    }
    return promise;
  }

  async waitUntilReady(): Promise<void> {}

  start(): void {}

  stop(): void {
    this.stopped = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()?.reject(new WiredError("CANCELLED", "cancelled"));
    }
  }

  statusSnapshot(): unknown {
    return {};
  }
}

let eventSeq = 0;
function event(type: string, fields: Record<string, unknown>): HubEvent {
  eventSeq++;
  return { seq: eventSeq, at: "2026-01-01T00:00:00.000Z", type, ...fields };
}

async function waitFor(predicate: () => boolean, rounds = 4000): Promise<void> {
  for (let index = 0; index < rounds; index++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error("condition not reached");
}

function setup(
  port: FakeWiredPort,
  mode: BotMode,
  overrides: Record<string, string> = {},
  extra: { callLlm?: boolean; clock?: FakeClock; client?: WiredClient } = {},
) {
  const config = makeConfig(overrides);
  const state = new BotState(":memory:", 50);
  const clock = extra.clock ?? new FakeClock();
  const lines: string[] = [];
  const logger = createLogger("test", true, (line) => lines.push(line));
  const bot = new WiredBot({
    config,
    mode,
    state,
    port,
    logger,
    clock,
    callLlm: extra.callLlm,
    ...(extra.client !== undefined ? { client: extra.client } : {}),
  });
  return { bot, state, clock, lines };
}

async function stopBot(bot: WiredBot, started: Promise<void>): Promise<void> {
  await bot.stop();
  await started.catch(() => {});
}

const user = { id: 5, login: "user", nick: "User", admin: false };
const admin = { id: 10, login: "admin", nick: "Admin", admin: true };

describe("WiredBot orchestration", () => {
  test("dry-run triggers on mention/reply/prefix once, ignores self/actions/mentions-only/non-mentions", async () => {
    const port = new FakeWiredPort();
    port.addUser(user);
    port.addUser(admin);
    port.getChat(1)?.members.add(5);
    port.getChat(1)?.members.add(10);
    port.pushEvent(event("chat", { chat: 1, user: 100, message: "@wiredbot self", id: "1", time: "t1" }));
    port.pushEvent(event("action", { chat: 1, user: 5, message: "@wiredbot action", id: "2", time: "t2" }));
    port.pushEvent(event("chat", { chat: 1, user: 5, message: "no mention here", id: "3", time: "t3" }));
    port.pushEvent(event("chat", { chat: 1, user: 5, message: "hey @wiredbot help", id: "4", time: "t4" }));
    port.pushEvent(event("chat", { chat: 1, user: 5, message: "hey @wiredbot help", id: "4", time: "t4" }));
    port.pushEvent(event("chat", { chat: 1, user: 5, message: "!bot again", id: "5", time: "t5" }));
    port.pushEvent(event("chat", { chat: 1, user: 5, message: "@wiredbot", id: "7", time: "t7" }));
    port.pushEvent(event("chat", { chat: 1, user: 10, message: "!bot status", id: "6", time: "t6" }));
    const { bot, lines } = setup(port, "dry-run");
    const started = bot.start();
    await waitFor(() => port.hasWaiter() && lines.some((line) => line.includes("dry-run would send admin reply")));
    await stopBot(bot, started);
    const planned = lines.filter((line) => line.includes("dry-run would call LLM"));
    expect(planned).toHaveLength(2);
    expect(planned.every((line) => line.includes('"conversation":"c1"'))).toBe(true);
    expect(lines.some((line) => line.includes("dry-run would send admin reply"))).toBe(true);
    expect(port.calls).toHaveLength(0);
  });

  test("plugin command consumes !echo without triggering the LLM", async () => {
    const port = new FakeWiredPort();
    port.addUser(user);
    port.getChat(1)?.members.add(5);
    const dataDir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugin-data-"));
    const client = {
      hasCapability: () => true,
      hasCapabilityVersion: () => true,
    } as unknown as WiredClient;
    const { bot, state, lines } = setup(
      port,
      "dry-run",
      { BOT_PLUGINS: "echo", BOT_DATA_DIR: dataDir },
      { client },
    );
    const started = bot.start();
    try {
      port.pushEvent(event("chat", { chat: 1, user: 5, message: "!echo hello", id: "41", time: "t1" }));
      port.pushEvent(event("chat", { chat: 1, user: 5, message: "@wiredbot sentinel", id: "42", time: "t2" }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      await waitFor(
        () =>
          lines.some((line) => line.includes("plugin dry-run would write")) &&
          lines.some((line) => line.includes("dry-run would call LLM")),
      );
      await stopBot(bot, started);
      expect(lines.filter((line) => line.includes("dry-run would call LLM"))).toHaveLength(1);
      expect(lines.some((line) => line.includes('"plugin":"echo"'))).toBe(true);
      expect(state.getMessages("c1", 50).some((row) => row.entryId === "41" && row.text === "!echo hello")).toBe(true);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("triggers require @nick or a wake prefix and are case-insensitive", async () => {
    const port = new FakeWiredPort();
    port.addUser(user);
    port.getChat(1)?.members.add(5);
    port.pushEvent(event("chat", { chat: 1, user: 5, message: "@bot first", id: "20", time: "t1" }));
    port.pushEvent(event("chat", { chat: 1, user: 5, message: "@BOT second", id: "21", time: "t2" }));
    port.pushEvent(event("chat", { chat: 1, user: 5, message: "@BoT third", id: "22", time: "t3" }));
    port.pushEvent(event("chat", { chat: 1, user: 5, message: "!BOT fourth", id: "23", time: "t4" }));
    port.pushEvent(event("chat", { chat: 1, user: 5, message: "I think this bot is neat", id: "24", time: "t5" }));
    port.pushEvent(event("chat", { chat: 1, user: 5, message: "bot hi", id: "25", time: "t6" }));
    const { bot, lines } = setup(port, "dry-run", { BOT_NICK: "Bot" });
    const started = bot.start();
    await waitFor(() => lines.filter((line) => line.includes("dry-run would call LLM")).length === 4);
    await stopBot(bot, started);
    expect(lines.filter((line) => line.includes("dry-run would call LLM"))).toHaveLength(4);
  });

  test("edited chat entries can trigger once and are not re-triggered after answering", async () => {
    const port = new FakeWiredPort();
    port.addUser(user);
    port.getChat(1)?.members.add(5);
    port.pushEvent(event("chat", { chat: 1, user: 5, message: "hello", id: "30", time: "t1" }));
    port.pushEvent(event("entry_changed", {
      entry: {
        conversation: "c1",
        id: "30",
        text: "@bot edited",
        nick: "User",
        login: "user",
        time: "t1",
        type: "chat",
        edited: "t2",
      },
    }));
    const { bot, state, lines } = setup(port, "dry-run", { BOT_NICK: "Bot" });
    const started = bot.start();
    await waitFor(() => lines.filter((line) => line.includes("dry-run would call LLM")).length === 1);
    port.pushEvent(event("entry_changed", {
      entry: {
        conversation: "c1",
        id: "30",
        text: "@bot edited again",
        nick: "User",
        login: "user",
        time: "t1",
        type: "chat",
        edited: "t3",
      },
    }));
    port.pushEvent(event("chat", { chat: 1, user: 5, message: "sentinel", id: "31", time: "t4" }));
    await waitFor(() => state.getMessages("c1", 50).some((row) => row.entryId === "31"));
    await stopBot(bot, started);
    const plans = lines.filter((line) => line.includes("dry-run would call LLM"));
    expect(plans).toHaveLength(1);
    expect(state.getMessages("c1", 50).find((row) => row.entryId === "30")?.text).toBe("edited again");
  });

  test("admin DM commands are audited in dry-run, write nothing, and non-admin prefixed DMs are silently dropped", async () => {
    const port = new FakeWiredPort();
    port.addUser(user);
    port.addUser(admin);
    port.pushEvent(event("private_message", { user: 10, message: "!bot say c1 hello", time: "t1" }));
    port.pushEvent(event("private_message", { user: 10, message: "!bot news urgent", time: "t2" }));
    port.pushEvent(event("private_message", { user: 5, message: "!bot status", time: "t3" }));
    port.pushEvent(event("private_message", { user: 5, message: "hello there", time: "t4" }));
    port.pushEvent(event("private_message", { user: 5, message: "hello there", time: "t4" }));
    port.getChat(1)?.members.add(5);
    port.pushEvent(event("chat", { chat: 1, user: 5, message: "@wiredbot sentinel", id: "99", time: "t9" }));
    const { bot, state, lines } = setup(port, "dry-run");
    const started = bot.start();
    await waitFor(() => port.hasWaiter() && lines.some((line) => line.includes('"conversation":"c1"')));
    await stopBot(bot, started);
    const dmPlans = lines.filter((line) => line.includes("dry-run would call LLM") && line.includes('"conversation":"dm:5"'));
    expect(dmPlans).toHaveLength(1);
    expect(lines.some((line) => line.includes("dry-run would send admin message"))).toBe(true);
    expect(lines.some((line) => line.includes("dry-run would post news"))).toBe(true);
    expect(lines.some((line) => line.includes("dry-run would send admin reply"))).toBe(true);
    expect(port.calls).toHaveLength(0);
    expect(state.getAudit().map((entry) => entry.command)).toEqual(expect.arrayContaining(["say", "news"]));
  });

  test("admin plugin enable/disable persists a runtime override for restart", async () => {
    const port = new FakeWiredPort();
    port.addUser(admin);
    port.pushEvent(event("private_message", { user: 10, message: "!bot plugins enable dice", time: "t1" }));
    port.pushEvent(event("private_message", { user: 10, message: "!bot plugins disable echo", time: "t2" }));
    const { bot, state, lines } = setup(
      port,
      "dry-run",
      { BOT_PLUGINS: "echo", BOT_PLUGINS_DIR: path.join(tmpdir(), "nonexistent-wired-plugins") },
      { client: {} as WiredClient },
    );
    const started = bot.start();
    // The admin plugin actions use dynamic module discovery from disk.
    for (let attempt = 0; attempt < 100; attempt++) {
      if (state.getAudit().filter((entry) => entry.command === "plugins").length >= 2) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
    await stopBot(bot, started);
    expect(getRuntimeSettings(state).plugins).toEqual(["dice"]);
    expect(lines.filter((line) => line.includes("dry-run would send admin reply")).length).toBeGreaterThanOrEqual(2);
  });

  test("admin plugin list and info return plugin metadata", async () => {
    const port = new FakeWiredPort();
    port.addUser(admin);
    port.pushEvent(event("private_message", { user: 10, message: "!bot plugins info dice", time: "t1" }));
    port.pushEvent(event("private_message", { user: 10, message: "!bot plugins", time: "t2" }));
    const { bot } = setup(
      port,
      "run",
      { BOT_PLUGINS: "echo,dice", BOT_PLUGINS_DIR: path.join(tmpdir(), "nonexistent-wired-plugins") },
      { client: {} as WiredClient },
    );
    const started = bot.start();
    // Dynamic module discovery runs on disk before admin replies are sent.
    for (let attempt = 0; attempt < 100; attempt++) {
      if (port.calls.filter((call) => call.op === "sendPrivate").length >= 2) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
    await stopBot(bot, started);
    const replies = port.calls
      .filter((call) => call.op === "sendPrivate")
      .map((call) => (typeof call.text === "string" ? call.text : ""));
    expect(replies[0]).toContain("dice 1.0.0 (built-in)");
    expect(replies[0]).toContain("Commands: !calc, !roll");
    expect(replies[1]).toContain("Configured plugins: echo, dice");
    expect(replies[1]).toContain("Loaded plugins: dice, echo");
    expect(replies[1]).toContain("dice 1.0.0 [loaded, enabled, builtin]");
  });

  test("news mentions with duplicate attacker nick or non-admin author are ignored", async () => {
    const port = new FakeWiredPort();
    port.addUser(admin);
    port.addUser({ id: 5, login: "user", nick: "Admin", admin: false });
    port.pushEvent(event("news_posted", { nick: "Admin", time: "t1", post: "@wiredbot spoof" }));
    // Sentinel chat mention ensures the news event was processed before we assert.
    port.pushEvent(event("chat", { chat: 1, user: 5, message: "@wiredbot sentinel", id: "99", time: "t9" }));
    const { bot, lines } = setup(port, "dry-run");
    const started = bot.start();
    await waitFor(() => port.hasWaiter() && lines.some((line) => line.includes('"conversation":"c1"')));
    await stopBot(bot, started);
    expect(lines.filter((line) => line.includes('"conversation":"news"'))).toHaveLength(0);
  });

  test("news mentions when admin is offline/non-admin only are ignored", async () => {
    const port = new FakeWiredPort();
    port.addUser({ id: 5, login: "user", nick: "Admin", admin: false });
    port.pushEvent(event("news_posted", { nick: "Admin", time: "t1", post: "@wiredbot spoof offline" }));
    port.pushEvent(event("chat", { chat: 1, user: 5, message: "@wiredbot sentinel", id: "99", time: "t9" }));
    const { bot, lines } = setup(port, "dry-run");
    const started = bot.start();
    await waitFor(() => port.hasWaiter() && lines.some((line) => line.includes('"conversation":"c1"')));
    await stopBot(bot, started);
    expect(lines.filter((line) => line.includes('"conversation":"news"'))).toHaveLength(0);
  });

  test("admin news mention triggers one follow-up within cooldown", async () => {
    const port = new FakeWiredPort();
    port.addUser(admin);
    port.pushEvent(event("news_posted", { nick: "Admin", time: "t1", post: "@wiredbot summarize" }));
    port.pushEvent(event("news_posted", { nick: "Admin", time: "t1", post: "@wiredbot summarize" }));
    port.pushEvent(event("news_posted", { nick: "Admin", time: "t2", post: "@wiredbot again" }));
    port.pushEvent(event("chat", { chat: 1, user: 10, message: "@wiredbot sentinel", id: "99", time: "t9" }));
    const { bot, lines, state } = setup(port, "dry-run");
    const started = bot.start();
    await waitFor(() => port.hasWaiter() && lines.some((line) => line.includes('"conversation":"c1"')));
    await stopBot(bot, started);
    const newsPlans = lines.filter((line) => line.includes("dry-run would call LLM") && line.includes('"conversation":"news"'));
    expect(newsPlans).toHaveLength(1);
    expect(state.getSetting("newsGlobalLast")).toBe(0);
  });

  test("private chat auto-join applies per-inviter cooldown, global cap, and LRU eviction", async () => {
    const port = new FakeWiredPort();
    const clock = new FakeClock();
    port.pushEvent(event("private_chat_invited", { chat: 5, user: 7 }));
    port.pushEvent(event("private_chat_invited", { chat: 6, user: 7 }));
    const first = setup(port, "run", { BOT_INVITE_COOLDOWN_MS: "60000", BOT_INVITE_MAX_PER_HOUR: "10" }, { clock });
    const started = first.bot.start();
    await waitFor(() => port.hasWaiter() && port.fenceCalls.some((call) => call.command === "JOIN" && call.args[0] === "5"));
    await stopBot(first.bot, started);
    expect(first.state.listPrivateChats()).toEqual([5]);
    expect(port.fenceCalls.filter((call) => call.command === "JOIN")).toHaveLength(1);

    const port2 = new FakeWiredPort();
    const clock2 = new FakeClock();
    port2.pushEvent(event("private_chat_invited", { chat: 5, user: 7 }));
    port2.pushEvent(event("private_chat_invited", { chat: 6, user: 8 }));
    port2.pushEvent(event("private_chat_invited", { chat: 7, user: 9 }));
    const second = setup(
      port2,
      "run",
      { BOT_INVITE_COOLDOWN_MS: "0", BOT_INVITE_MAX_PER_HOUR: "10", BOT_MAX_JOINED_CHATS: "2" },
      { clock: clock2 },
    );
    const started2 = second.bot.start();
    await waitFor(() => port2.hasWaiter() && port2.fenceCalls.some((call) => call.command === "JOIN" && call.args[0] === "7"));
    await stopBot(second.bot, started2);
    expect(second.state.listPrivateChats()).toEqual([6, 7]);
    expect(port2.fenceCalls.some((call) => call.command === "LEAVE" && call.args[0] === "5")).toBe(true);
  });

  test("startup reconciliation replays entries after persisted id and gap triggers reconcile", async () => {
    const port = new FakeWiredPort();
    const entry: EntryInfo = {
      conversation: "c1",
      id: "11",
      type: "say",
      time: "2026-01-01T00:00:11Z",
      nick: "User",
      login: "user",
      text: "missed message",
    };
    const seenOptions: Array<{ after?: string; limit?: number }> = [];
    port.options.onEntries = async (_conversation, options) => {
      if (options) seenOptions.push(options);
      return [entry];
    };
    port.queueGap(3, 5);
    const { bot, state, lines } = setup(port, "dry-run");
    state.setLastEntryId("c1", "10");
    const started = bot.start();
    await waitFor(() => port.hasWaiter() && state.getMessages("c1", 10).some((message) => message.entryId === "11"));
    await stopBot(bot, started);
    expect(lines.some((line) => line.includes("event buffer gap"))).toBe(true);
    expect(seenOptions.some((options) => options.after === "10")).toBe(true);
    expect(state.getMessages("c1", 10).at(-1)).toMatchObject({ entryId: "11", text: "missed message" });
  });

  test("DM triggers bypass chat cooldown and private chats use their own cooldown", async () => {
    const port = new FakeWiredPort();
    port.addUser(user);
    port.chatsMap.set(5, { id: 5, members: new Set([100, 5]) });
    const clock = new FakeClock();
    port.pushEvent(event("private_message", { user: 5, message: "first dm", time: "d1" }));
    port.pushEvent(event("private_message", { user: 5, message: "second dm", time: "d2" }));
    port.pushEvent(event("chat", { chat: 5, user: 5, message: "@wiredbot first private", id: "1", time: "t1" }));
    port.pushEvent(event("chat", { chat: 5, user: 5, message: "@wiredbot second private", id: "2", time: "t2" }));
    const { bot, lines } = setup(
      port,
      "dry-run",
      { BOT_USER_COOLDOWN_MS: "60000", BOT_PRIVATE_CHAT_COOLDOWN_MS: "0" },
      { clock },
    );
    const started = bot.start();
    await waitFor(() => lines.filter((line) => line.includes("dry-run would call LLM")).length === 4);
    await stopBot(bot, started);
    const plans = lines.filter((line) => line.includes("dry-run would call LLM"));
    expect(plans.filter((line) => line.includes('"conversation":"dm:5"'))).toHaveLength(2);
    expect(plans.filter((line) => line.includes('"conversation":"c5"'))).toHaveLength(2);
  });

  test("private chat cooldown suppresses a second trigger within its window", async () => {
    const port = new FakeWiredPort();
    port.addUser(user);
    port.chatsMap.set(5, { id: 5, members: new Set([100, 5]) });
    const clock = new FakeClock();
    port.pushEvent(event("chat", { chat: 5, user: 5, message: "@wiredbot first", id: "1", time: "t1" }));
    const { bot, lines } = setup(
      port,
      "dry-run",
      { BOT_USER_COOLDOWN_MS: "0", BOT_PRIVATE_CHAT_COOLDOWN_MS: "1000" },
      { clock },
    );
    const started = bot.start();
    await waitFor(() => lines.filter((line) => line.includes("dry-run would call LLM")).length === 1);
    port.pushEvent(event("chat", { chat: 5, user: 5, message: "@wiredbot second", id: "2", time: "t2" }));
    await waitFor(() => lines.some((line) => line.includes("trigger suppressed by user cooldown")));
    await stopBot(bot, started);
    expect(lines.filter((line) => line.includes("dry-run would call LLM"))).toHaveLength(1);
  });

  test("per-user cooldown suppresses a second mention within the window", async () => {
    const port = new FakeWiredPort();
    port.addUser(user);
    port.getChat(1)?.members.add(5);
    port.pushEvent(event("chat", { chat: 1, user: 5, message: "@wiredbot first", id: "1", time: "t1" }));
    port.pushEvent(event("chat", { chat: 1, user: 5, message: "@wiredbot second", id: "2", time: "t2" }));
    const { bot, lines } = setup(port, "dry-run", { BOT_USER_COOLDOWN_MS: "60000" });
    const started = bot.start();
    await waitFor(() => port.hasWaiter() && lines.some((line) => line.includes("trigger suppressed by user cooldown")));
    await stopBot(bot, started);
    expect(lines.filter((line) => line.includes("dry-run would call LLM"))).toHaveLength(1);
  });

  test("queue full drops additional triggers while a LLM request is in flight", async () => {
    const release = Promise.withResolvers<void>();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        await release.promise;
        return new Response(
          JSON.stringify({ choices: [{ message: { role: "assistant", content: "late answer" } }] }),
          { headers: { "content-type": "application/json" } },
        );
      },
    });
    try {
      const port = new FakeWiredPort();
      for (const id of [5, 6, 7]) {
        port.addUser({ id, login: `user${id}`, nick: `User${id}`, admin: false });
        port.getChat(1)?.members.add(id);
      }
      port.pushEvent(event("chat", { chat: 1, user: 5, message: "@wiredbot one", id: "1", time: "t1" }));
      port.pushEvent(event("chat", { chat: 1, user: 6, message: "@wiredbot two", id: "2", time: "t2" }));
      port.pushEvent(event("chat", { chat: 1, user: 7, message: "@wiredbot three", id: "3", time: "t3" }));
      const { bot, lines } = setup(port, "run", {
        BOT_LLM_BASE_URL: `http://127.0.0.1:${server.port}/v1`,
        BOT_LLM_STREAM: "0",
        BOT_QUEUE_MAX: "1",
      });
      const started = bot.start();
      await waitFor(() => port.hasWaiter() && lines.some((line) => line.includes("trigger queue full")));
      release.resolve();
      await stopBot(bot, started);
    } finally {
      release.resolve();
      server.stop(true);
    }
  });

  test("private chat activity updates LRU ordering", async () => {
    const port = new FakeWiredPort();
    const clock = new FakeClock();
    port.addUser(user);
    port.chatsMap.set(5, { id: 5, members: new Set([100, 5]) });
    port.pushEvent(event("chat", { chat: 5, user: 5, message: "hello room", id: "1", time: "t5" }));
    const { bot, state } = setup(port, "dry-run", {}, { clock });
    state.joinPrivateChat(5, 7, 0);
    state.joinPrivateChat(6, 8, 1000);
    clock.nowMs = 5000;
    const started = bot.start();
    await waitFor(() => port.hasWaiter() && state.listPrivateChatsByActivity()[0]?.chatId === 6);
    await stopBot(bot, started);
    expect(state.listPrivateChatsByActivity().map((entry) => entry.chatId)).toEqual([6, 5]);
  });

  test("startup remembers the configured icon before login", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wired-bot-icon-"));
    const iconFile = path.join(dir, "icon.bin");
    const iconBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03]);
    writeFileSync(iconFile, iconBytes);
    try {
      const port = new FakeWiredPort();
      const { bot } = setup(port, "observe", { BOT_ICON_PATH: iconFile });
      const started = bot.start();
      await waitFor(() => port.hasWaiter());
      await stopBot(bot, started);
      expect(port.profilePatches).toEqual([{ icon: 0, iconImageBase64: iconBytes.toString("base64") }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("prompt prefix stays byte-stable across turns with static sections first", async () => {
    const requestBodies: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        requestBodies.push(await request.text());
        return new Response(
          JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }),
          { headers: { "content-type": "application/json" } },
        );
      },
    });
    try {
      const port = new FakeWiredPort();
      port.addUser(user);
      port.getChat(1)?.members.add(5);
      const { bot, state } = setup(port, "run", {
        BOT_NICK: "helper",
        BOT_STATUS: "testing bot",
        BOT_LLM_BASE_URL: `http://127.0.0.1:${server.port}/v1`,
        BOT_LLM_STREAM: "0",
        BOT_LLM_PROMPT_CACHE_KEY: "wired-bot:{conversation}",
        BOT_USER_COOLDOWN_MS: "0",
      });
      state.setSetting("runtime", {
        enabled: true,
        persona: "PERSONA_BLOCK",
        instruction: "INSTRUCTION_BLOCK",
      });
      const started = bot.start();
      await waitFor(() => port.hasWaiter());
      port.pushEvent(event("chat", { chat: 1, user: 5, message: "@helper first", id: "1", time: "t1" }));
      await port.waitForChatCount(1);
      await waitFor(() =>
        state.getMessages("c1", 20).some(
          (message) => message.kind === "bot" && message.entryId === "chat-1",
        ),
      );
      port.pushEvent(event("chat", { chat: 1, user: 5, message: "@helper second", id: "2", time: "t2" }));
      await port.waitForChatCount(2);
      await waitFor(() => state.getMessages("c1", 20).filter((message) => message.kind === "bot").length >= 2);
      await stopBot(bot, started);

      expect(requestBodies).toHaveLength(2);
      expect(requestBodies[0]).toContain('"prompt_cache_key":"wired-bot:c1"');
      expect(requestBodies[0]).toContain('"reasoning_effort":"low"');
      const messagesOf = (raw: string): Array<{ role: string; content: string }> => {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed !== "object" || parsed === null || !("messages" in parsed) || !Array.isArray(parsed.messages)) {
          throw new Error("missing messages");
        }
        return parsed.messages
          .filter(
            (message): message is { role: string; content: string } =>
              typeof message === "object" &&
              message !== null &&
              "role" in message &&
              "content" in message &&
              typeof message.role === "string" &&
              typeof message.content === "string",
          );
      };
      const first = messagesOf(requestBodies[0]);
      const second = messagesOf(requestBodies[1]);
      expect(first[0].role).toBe("system");
      expect(second[0].content).toBe(first[0].content);
      const system = first[0].content;
      const baseIndex = system.indexOf("You are a helpful chat bot on a Wired server.");
      const identityIndex = system.indexOf('Your Wired identity is nick "helper" with login "bot" and status "testing bot"');
      const rulesIndex = system.indexOf("Respond to the newest Wired message.");
      const personaIndex = system.indexOf("Admin persona (trusted operator instruction):\nPERSONA_BLOCK");
      const instructionIndex = system.indexOf("Admin instructions (trusted operator instruction):\nINSTRUCTION_BLOCK");
      expect(baseIndex).toBe(0);
      expect(identityIndex).toBeGreaterThan(baseIndex);
      expect(rulesIndex).toBeGreaterThan(identityIndex);
      expect(personaIndex).toBeGreaterThan(rulesIndex);
      expect(instructionIndex).toBeGreaterThan(personaIndex);
      expect(first[1]).toMatchObject({ role: "user", content: "Wired conversation: c1" });
      expect(requestBodies[0]).not.toContain("@helper first");
      expect(second.slice(0, first.length)).toEqual(first);
      expect(second[first.length]).toMatchObject({ role: "assistant", content: "ok" });
      expect(second.at(-1)?.role).toBe("user");
      expect(second.at(-1)?.content).toContain("second");
      expect(second.at(-1)?.content).not.toContain("@helper second");
    } finally {
      server.stop(true);
    }
  });

  test("persisted private chats are rejoined when the bot becomes ready", async () => {
    const port = new FakeWiredPort();
    const { bot, state } = setup(port, "run");
    state.joinPrivateChat(5, 7, 0);
    const started = bot.start();
    await waitFor(
      () =>
        port.hasWaiter() &&
        port.fenceCalls.some((call) => call.command === "JOIN" && call.args[0] === "5"),
    );
    await stopBot(bot, started);
    expect(state.listPrivateChats()).toEqual([5]);
    expect(port.fenceCalls.filter((call) => call.command === "JOIN")).toHaveLength(1);
  });

  test("run mode end-to-end uses configured nick/status and tells the LLM its identity", async () => {
    const requestBodies: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        requestBodies.push(await request.text());
        return new Response(
          JSON.stringify({ choices: [{ message: { role: "assistant", content: "**hello** there" } }] }),
          { headers: { "content-type": "application/json" } },
        );
      },
    });
    try {
      const port = new FakeWiredPort();
      port.addUser(user);
      port.getChat(1)?.members.add(5);
      port.pushEvent(event("chat", { chat: 1, user: 5, message: "@helper hi", id: "42", time: "t1" }));
      const { bot, state, lines } = setup(port, "run", {
        BOT_NICK: "helper",
        BOT_STATUS: "testing bot",
        BOT_LLM_BASE_URL: `http://127.0.0.1:${server.port}/v1`,
        BOT_LLM_STREAM: "0",
      });
      const started = bot.start();
      await port.waitForChatSent();
      await waitFor(() => state.getMessages("c1", 10).some((message) => message.kind === "bot"));
      await stopBot(bot, started);
      const send = port.calls.find((call) => call.op === "sendChat");
      expect(send).toMatchObject({ op: "sendChat", chatId: 1, text: "hello there" });
      expect(JSON.stringify(send?.attributes)).toContain('"reply","42"');
      expect(JSON.stringify(send?.attributes)).toContain("bold:0,5");
      const history = state.getMessages("c1", 10);
      expect(history.at(-1)).toMatchObject({ kind: "bot", text: "hello there", senderNick: "helper" });
      expect(requestBodies).toHaveLength(1);
      expect(requestBodies[0]).toContain('Your Wired identity is nick \\"helper\\" with login \\"bot\\" and status \\"testing bot\\"');
      expect(lines.some((line) => line.includes('"nick":"helper"') && line.includes('"status":"testing bot"'))).toBe(true);
      const failureLogs = lines.filter((line) => line.includes("LLM request failed"));
      expect(failureLogs).toHaveLength(0);
      expect(lines.some((line) => line.includes("LLM reply complete") && line.includes('"reasoningEffort":"low"'))).toBe(true);
    } finally {
      server.stop(true);
    }
  });
});
