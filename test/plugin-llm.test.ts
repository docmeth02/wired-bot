import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { HubEvent, OutgoingAttribute, WiredClient } from "@wired/client";
import { createBudgets } from "../src/budget.ts";
import type { BotConfig } from "../src/config.ts";
import { LlmError, type CompleteRequest } from "../src/llm.ts";
import { createLogger, silentLogger, type Logger } from "../src/log.ts";
import type { PluginLlmBackend, PluginLlmDefaults } from "../src/plugin-llm.ts";
import { createPluginLlm } from "../src/plugin-llm.ts";
import { PluginHost } from "../src/plugin-host.ts";
import type { PluginMessageEvent } from "../src/plugin.ts";
import { FakeClock, makeConfig } from "./helpers.ts";

class FakeBackend implements PluginLlmBackend {
  calls: Array<{ preset: string; request: CompleteRequest }> = [];
  handler: (preset: string, request: CompleteRequest) => Promise<string> = async () => "summary";
  private waiters: Array<{ count: number; resolve: () => void }> = [];

  async complete(presetName: string, request: CompleteRequest): Promise<string> {
    this.calls.push({ preset: presetName, request });
    const result = this.handler(presetName, request);
    const ready = this.waiters.filter((waiter) => this.calls.length >= waiter.count);
    this.waiters = this.waiters.filter((waiter) => this.calls.length < waiter.count);
    for (const waiter of ready) waiter.resolve();
    return result;
  }

  waitForCalls(count: number): Promise<void> {
    if (this.calls.length >= count) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push({ count, resolve }));
  }
}

function makeLlm(
  overrides: Record<string, string> = {},
  backend = new FakeBackend(),
  options: {
    mode?: "run" | "dry-run";
    logger?: Logger;
    defaults?: () => PluginLlmDefaults;
    now?: () => number;
  } = {},
) {
  const config = makeConfig(overrides);
  const llm = createPluginLlm({
    name: "demo",
    mode: options.mode ?? "run",
    config,
    llm: backend,
    logger: options.logger ?? silentLogger,
    ...(options.defaults ? { defaults: options.defaults } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  return { config, backend, llm };
}

describe("plugin LLM interface", () => {
  test("sends an isolated one-shot request and logs only metadata", async () => {
    const backend = new FakeBackend();
    backend.handler = async (_preset, request) => {
      request.onMetrics?.({
        round: 0,
        durationMs: 4,
        contentChars: 13,
        reasoningChars: 2,
        toolCalls: 0,
        toolNames: [],
        stream: false,
        usage: { promptTokens: 10, completionTokens: 4 },
      });
      return "secret answer";
    };
    const lines: string[] = [];
    const logger = createLogger("test", true, (line) => lines.push(line));
    const { llm } = makeLlm({ BOT_LLM_MAX_OUTPUT_TOKENS: "2048" }, backend, { logger });
    try {
      const result = await llm.complete({ system: "plugin system", prompt: "secret input" });
      expect(result).toEqual({
        text: "secret answer",
        preset: "default",
        model: "test-model",
        durationMs: expect.any(Number),
        usage: { promptTokens: 10, completionTokens: 4 },
      });
      expect(backend.calls).toHaveLength(1);
      const request = backend.calls[0]!.request;
      expect(backend.calls[0]!.preset).toBe("default");
      expect(request.messages).toEqual([
        { role: "system", content: "plugin system" },
        { role: "user", content: "secret input" },
      ]);
      expect(request.reasoningEffort).toBe("low");
      expect(request.maxOutputTokens).toBe(2048);
      expect(request.signal).toBeInstanceOf(AbortSignal);
      expect(request.tools).toBeUndefined();
      expect(request.executeTool).toBeUndefined();
      expect(request.onText).toBeUndefined();
      expect(request.promptCacheKey).toBeUndefined();
      const output = lines.join("\n");
      expect(output).toContain("plugin LLM complete");
      expect(output).not.toContain("secret input");
      expect(output).not.toContain("secret answer");
    } finally {
      llm.dispose();
    }
  });

  test("accepts plugin messages, explicit preset, effort, and bounded max output", async () => {
    const backend = new FakeBackend();
    const { llm } = makeLlm(
      {
        BOT_LLM_PRESETS: JSON.stringify({
          default: { model: "base-model", efforts: ["low", "high"], maxOutputTokens: 256 },
          smart: { model: "smart-model", efforts: ["medium"] },
        }),
      },
      backend,
    );
    try {
      await llm.complete({
        messages: [
          { role: "user", content: "question" },
          { role: "assistant", content: "answer" },
          { role: "user", content: "follow-up" },
        ],
        preset: "smart",
        reasoningEffort: "disabled",
        maxOutputTokens: 150,
      });
      expect(backend.calls[0]!.preset).toBe("smart");
      expect(backend.calls[0]!.request.messages).toEqual([
        { role: "user", content: "question" },
        { role: "assistant", content: "answer" },
        { role: "user", content: "follow-up" },
      ]);
      expect(backend.calls[0]!.request.reasoningEffort).toBe("disabled");
      expect(backend.calls[0]!.request.maxOutputTokens).toBe(150);

      await llm.complete({ prompt: "default" });
      expect(backend.calls[1]!.request.maxOutputTokens).toBe(256);

      await llm.complete({ prompt: "clamp", maxOutputTokens: 300 });
      expect(backend.calls[2]!.request.maxOutputTokens).toBe(256);
      expect(backend.calls).toHaveLength(3);
    } finally {
      llm.dispose();
    }
  });

  test("validates requests, limits, presets, efforts, and aborted signals", async () => {
    const backend = new FakeBackend();
    const { llm } = makeLlm(
      {
        BOT_LLM_PRESETS: JSON.stringify({
          default: { model: "base-model", efforts: ["low", "high"] },
          smart: { model: "smart-model", efforts: ["medium"] },
        }),
      },
      backend,
    );
    try {
      await expect(llm.complete({})).rejects.toMatchObject({ kind: "invalid_request" });
      await expect(llm.complete({ prompt: "x", messages: [{ role: "user", content: "y" }] })).rejects.toMatchObject({
        kind: "invalid_request",
      });
      await expect(
        llm.complete({ messages: [{ role: "system", content: "x" } as never] }),
      ).rejects.toMatchObject({ kind: "invalid_request" });
      await expect(llm.complete({ prompt: "   " })).rejects.toMatchObject({ kind: "invalid_request" });
      await expect(
        llm.complete({ messages: Array.from({ length: 17 }, () => ({ role: "user" as const, content: "x" })) }),
      ).rejects.toMatchObject({ kind: "invalid_request" });
      await expect(llm.complete({ prompt: "x".repeat(65_537) })).rejects.toMatchObject({ kind: "invalid_request" });
      await expect(llm.complete({ prompt: "x", preset: "missing" })).rejects.toMatchObject({ kind: "config" });
      await expect(llm.complete({ prompt: "x", preset: "../bad" })).rejects.toMatchObject({ kind: "config" });
      await expect(llm.complete({ prompt: "x", reasoningEffort: "max" })).rejects.toMatchObject({
        kind: "invalid_request",
      });
      await expect(llm.complete({ prompt: "x", maxOutputTokens: 0 })).rejects.toMatchObject({
        kind: "invalid_request",
      });
      await expect(llm.complete({ prompt: "x", maxOutputTokens: 4097 })).rejects.toMatchObject({
        kind: "invalid_request",
      });
      const signal = new AbortController();
      signal.abort();
      await expect(llm.complete({ prompt: "x", signal: signal.signal })).rejects.toMatchObject({ kind: "aborted" });
      expect(backend.calls).toHaveLength(0);
    } finally {
      llm.dispose();
    }
  });

  test("uses atomic runtime defaults and reconciles an unsupported default effort", async () => {
    const backend = new FakeBackend();
    let calls = 0;
    const { llm } = makeLlm(
      {
        BOT_LLM_PRESETS: JSON.stringify({
          default: { model: "base-model", efforts: ["low", "high"] },
          smart: { model: "smart-model", efforts: ["medium"] },
        }),
      },
      backend,
      {
        defaults: () => {
          calls++;
          return { preset: "smart", reasoningEffort: "high" };
        },
      },
    );
    try {
      await llm.complete({ prompt: "hello" });
      expect(calls).toBe(1);
      expect(backend.calls[0]!.preset).toBe("smart");
      expect(backend.calls[0]!.request.reasoningEffort).toBe("medium");
    } finally {
      llm.dispose();
    }
  });

  test("rejects dry-run before resolving an unconfigured LLM", async () => {
    const backend = new FakeBackend();
    const { config } = makeLlm({ BOT_LLM_MODEL: "" }, backend, { mode: "dry-run" });
    expect(config.llm.presets.size).toBe(0);
    const llm = createPluginLlm({
      name: "demo",
      mode: "dry-run",
      config,
      llm: backend,
      logger: silentLogger,
    });
    try {
      await expect(llm.complete({ prompt: "hello" })).rejects.toMatchObject({ kind: "dry_run" });
      expect(backend.calls).toHaveLength(0);
    } finally {
      llm.dispose();
    }
  });

  test("expires rate-limit entries after the window", async () => {
    const backend = new FakeBackend();
    let current = 1000;
    const { llm } = makeLlm(
      { BOT_PLUGIN_LLM_MAX_PER_MINUTE: "1" },
      backend,
      { now: () => current },
    );
    try {
      await llm.complete({ prompt: "one" });
      await expect(llm.complete({ prompt: "two" })).rejects.toMatchObject({ kind: "rate_limit" });
      current += 60_001;
      await expect(llm.complete({ prompt: "three" })).resolves.toMatchObject({ text: "summary" });
      expect(backend.calls).toHaveLength(2);
    } finally {
      llm.dispose();
    }
  });

  test("enforces concurrency and per-plugin rate limits", async () => {
    const backend = new FakeBackend();
    const pending = Promise.withResolvers<string>();
    backend.handler = async () => pending.promise;
    const { llm } = makeLlm(
      { BOT_PLUGIN_LLM_MAX_CONCURRENT: "1", BOT_PLUGIN_LLM_MAX_PER_MINUTE: "1" },
      backend,
    );
    try {
      const first = llm.complete({ prompt: "one" });
      await expect(llm.complete({ prompt: "two" })).rejects.toMatchObject({ kind: "busy" });
      pending.resolve("done");
      await expect(first).resolves.toMatchObject({ text: "done" });
      await expect(llm.complete({ prompt: "three" })).rejects.toMatchObject({ kind: "rate_limit" });
      expect(backend.calls).toHaveLength(1);
    } finally {
      llm.dispose();
    }
  });

  test("aborts in-flight and future calls on dispose", async () => {
    const backend = new FakeBackend();
    let aborted = false;
    backend.handler = async (_preset, request) =>
      new Promise<string>((_resolve, reject) => {
        request.signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(new LlmError("aborted", "aborted"));
          },
          { once: true },
        );
      });
    const { llm } = makeLlm({}, backend);
    const pending = llm.complete({ prompt: "wait" });
    await Promise.resolve();
    llm.dispose();
    await expect(pending).rejects.toMatchObject({ kind: "disposed" });
    expect(aborted).toBe(true);
    await expect(llm.complete({ prompt: "after" })).rejects.toMatchObject({ kind: "disposed" });
  });

  test("times out, rejects empty output, and strips unsafe upstream errors", async () => {
    const config = makeConfig();
    const preset = config.llm.presets.get("default")!;
    preset.timeoutMs = 25;
    const timeoutBackend = new FakeBackend();
    timeoutBackend.handler = async (_preset, request) =>
      new Promise<string>((_resolve, reject) => {
        request.signal?.addEventListener("abort", () => reject(new LlmError("aborted", "aborted")), { once: true });
      });
    const timeoutLlm = createPluginLlm({
      name: "demo",
      mode: "run",
      config,
      llm: timeoutBackend,
      logger: silentLogger,
    });
    try {
      await expect(timeoutLlm.complete({ prompt: "slow" })).rejects.toMatchObject({ kind: "timeout" });
    } finally {
      timeoutLlm.dispose();
    }

    const backend = new FakeBackend();
    const lines: string[] = [];
    const logger = createLogger("test", true, (line) => lines.push(line));
    const { llm } = makeLlm({}, backend, { logger });
    try {
      backend.handler = async () => "   ";
      await expect(llm.complete({ prompt: "empty" })).rejects.toMatchObject({ kind: "empty" });

      backend.handler = async () => {
        throw new LlmError("provider secret body", "http", {
          status: 429,
          cause: new Error("secret cause"),
        });
      };
      await expect(llm.complete({ prompt: "error" })).rejects.toMatchObject({
        kind: "http",
        status: 429,
        message: "LLM request failed (HTTP 429)",
      });
      try {
        await llm.complete({ prompt: "error again" });
      } catch (error) {
        expect((error as Error).message).not.toContain("provider secret body");
        expect((error as Error).cause).toBeUndefined();
      }
      const controller = new AbortController();
      backend.handler = async () => {
        controller.abort();
        throw new Error("transport abort");
      };
      await expect(llm.complete({ prompt: "abort", signal: controller.signal })).rejects.toMatchObject({
        kind: "aborted",
      });
      const output = lines.join("\n");
      expect(output).not.toContain("provider secret body");
      expect(output).not.toContain("secret cause");
    } finally {
      llm.dispose();
    }
  });
});

 interface FakeEntry {
  id: string;
  time: string;
  nick: string;
  text: string;
  login: string;
  edited?: string;
  deleted?: boolean;
  reply?: string;
}

interface FakeEntriesOptions {
  after?: string;
  before?: string;
  limit?: number;
  signal?: AbortSignal;
}

class FakePluginClient {
  calls: Array<Record<string, unknown>> = [];
  entriesCalls: Array<{ conversation: string; options?: FakeEntriesOptions }> = [];
  entriesResult: FakeEntry[] = [];
  entriesMore = false;
  private waiters: Array<{ count: number; resolve: () => void }> = [];

  waitForCalls(count: number): Promise<void> {
    if (this.calls.length >= count) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push({ count, resolve }));
  }

  private notifyCalls(): void {
    const ready = this.waiters.filter((waiter) => this.calls.length >= waiter.count);
    this.waiters = this.waiters.filter((waiter) => this.calls.length < waiter.count);
    for (const waiter of ready) waiter.resolve();
  }

  hasCapability(name: string): boolean {
    return name === "pictures" || name === "change" || name === "entries" || name === "boards";
  }

  hasCapabilityVersion(name: string, version: number): boolean {
    return name === "change" && version <= 2;
  }

  async sendChat(chatId: number, text: string, kind: "say" | "me", attributes: OutgoingAttribute[]): Promise<{ accepted: boolean; id?: string }> {
    this.calls.push({ op: "sendChat", chatId, text, kind, attributes });
    this.notifyCalls();
    return { accepted: true, id: "sent-1" };
  }

  async entries(
    conversation: string,
    options?: FakeEntriesOptions,
  ): Promise<{ conversation: string; entries: FakeEntry[]; more: boolean }> {
    this.entriesCalls.push({ conversation, ...(options !== undefined ? { options } : {}) });
    return { conversation, entries: this.entriesResult, more: this.entriesMore };
  }
}

function chatEvent(text: string, extra: Partial<PluginMessageEvent> = {}): PluginMessageEvent {
  const raw: HubEvent = {
    seq: 1,
    at: "2027-01-01T00:00:00.000Z",
    type: "chat",
    chat: 1,
    user: 5,
    message: text,
    id: "10",
    time: "t1",
  };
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
    raw,
    ...extra,
  };
}

function makeHost(
  backend: FakeBackend | undefined,
  mode: "run" | "dry-run",
  overrides: Record<string, string> = {},
) {
  const dataDir = mkdtempSync(path.join(tmpdir(), "wired-bot-plugin-llm-"));
  const config: BotConfig = makeConfig({
    BOT_PLUGINS: "tldr",
    BOT_DATA_DIR: dataDir,
    ...overrides,
  });
  const client = new FakePluginClient();
  const lines: string[] = [];
  const logger = createLogger("test", true, (line) => lines.push(line));
  const host = new PluginHost({
    config,
    mode,
    client: client as unknown as WiredClient,
    budgets: createBudgets(config, new FakeClock()),
    logger,
    ...(backend ? { llm: backend } : {}),
  });
  return { host, config, client, lines, dataDir };
}

describe("built-in tldr plugin", () => {
  test("summarizes in the background through ctx.llm and replies with formatted output", async () => {
    const backend = new FakeBackend();
    backend.handler = async () => "First point\n- Second point";
    const { host, client, dataDir } = makeHost(backend, "run");
    try {
      await host.load();
      expect(await host.dispatchMessage(chatEvent("!tldr The build is ready."))).toBe(true);
      await backend.waitForCalls(1);
      await client.waitForCalls(1);
      const call = backend.calls[0]!;
      expect(call.preset).toBe("default");
      expect(call.request.messages[0]?.role).toBe("system");
      expect(call.request.messages[0]?.content).toContain("untrusted");
      expect(call.request.messages[1]).toEqual({
        role: "user",
        content: expect.stringContaining("The build is ready."),
      });
      expect(call.request.maxOutputTokens).toBe(512);
      expect(call.request.tools).toBeUndefined();
      expect(client.calls[0]).toMatchObject({
        op: "sendChat",
        chatId: 1,
      });
      expect(client.calls[0]!.text).toContain("TL;DR:\nFirst point\nSecond point");
      const attributes = client.calls[0]!.attributes as Array<[string, string]>;
      expect(attributes).toContainEqual(["reply", "10"]);
      expect(attributes.some(([name]) => name === "style")).toBe(true);
    } finally {
      await host.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("dry-run reports what it would do without calling the LLM", async () => {
    const backend = new FakeBackend();
    const { host, client, lines, dataDir } = makeHost(backend, "dry-run");
    try {
      await host.load();
      expect(await host.dispatchMessage(chatEvent("!tldr Hello"))).toBe(true);
      expect(backend.calls).toHaveLength(0);
      expect(client.calls).toHaveLength(0);
      expect(lines.join("\n")).toContain("dry-run would call plugin LLM");
      expect(lines.join("\n")).toContain("plugin dry-run would write");
    } finally {
      await host.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("keeps a background summary alive after the command handler settles", async () => {
    const backend = new FakeBackend();
    const deferred = Promise.withResolvers<string>();
    let requestSignal: AbortSignal | undefined;
    backend.handler = async (_preset, request) => {
      requestSignal = request.signal;
      return deferred.promise;
    };
    const { host, client, dataDir } = makeHost(backend, "run");
    try {
      await host.load();
      expect(await host.dispatchMessage(chatEvent("!tldr finish later"))).toBe(true);
      await backend.waitForCalls(1);
      expect(requestSignal?.aborted).toBe(false);
      deferred.resolve("late answer");
      await client.waitForCalls(1);
      expect(client.calls[0]!.text).toContain("TL;DR:\nlate answer");
    } finally {
      await host.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("reports safe model failures and enforces sender cooldown", async () => {
    const backend = new FakeBackend();
    backend.handler = async () => {
      throw new LlmError("provider secret failure", "busy");
    };
    const { host, client, dataDir } = makeHost(backend, "run");
    try {
      await host.load();
      expect(await host.dispatchMessage(chatEvent("!tldr first"))).toBe(true);
      await backend.waitForCalls(1);
      await client.waitForCalls(1);
      expect(client.calls[0]!.text).toContain("The summarizer is busy");
      expect(String(client.calls[0]!.text)).not.toContain("provider secret failure");

      backend.handler = async () => "Second summary okay";
      expect(await host.dispatchMessage(chatEvent("!tldr second"))).toBe(true);
      await backend.waitForCalls(2);
      await client.waitForCalls(2);
      expect(client.calls[1]!.text).toContain("TL;DR:\nSecond summary okay");

      expect(await host.dispatchMessage(chatEvent("!tldr third"))).toBe(true);
      await client.waitForCalls(3);
      expect(client.calls[2]!.text).toContain("limited to one every 30 seconds");
      expect(backend.calls).toHaveLength(2);
    } finally {
      await host.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("summarizes chat since the sender's last tracked message", async () => {
    const backend = new FakeBackend();
    backend.handler = async () => "Chat summary";
    const { host, client, dataDir } = makeHost(backend, "run");
    try {
      await host.load();
      client.entriesResult = [
        { id: "10", time: "2027-01-01T00:00:00.000Z", nick: "User", text: "I am here", login: "user" },
        { id: "11", time: "2027-01-01T00:00:01.000Z", nick: "Other", text: "hello from other", login: "other" },
        { id: "12", time: "2027-01-01T00:00:02.000Z", nick: "User", text: "!tldr", login: "user" },
        { id: "13", time: "2027-01-01T00:00:03.000Z", nick: "Other", text: "after the command", login: "other" },
      ];
      expect(await host.dispatchMessage(chatEvent("I am here", { entryId: "10" }))).toBe(false);
      const stateFile = path.join(dataDir, "plugins", "tldr", "tldr-state.json");
      expect(JSON.parse(readFileSync(stateFile, "utf8")).markers["c1:uid:5"]).toBe("10");

      expect(await host.dispatchMessage(chatEvent("!tldr", { entryId: "12" }))).toBe(true);
      await backend.waitForCalls(1);
      await client.waitForCalls(1);
      await Bun.sleep(0);
      expect(client.entriesCalls[0]?.conversation).toBe("c1");
      expect(client.entriesCalls[0]?.options).toMatchObject({ after: "10", limit: 100 });
      const prompt = backend.calls[0]!.request.messages[1]!.content;
      expect(prompt).toContain("hello from other");
      expect(prompt).not.toContain("!tldr");
      expect(prompt).not.toContain("after the command");
      expect(client.calls[0]!.text).toContain("TL;DR:\nChat summary");
      expect(client.calls[0]!.attributes).toContainEqual(["reply", "12"]);
      expect(JSON.parse(readFileSync(stateFile, "utf8")).markers["c1:uid:5"]).toBe("12");
    } finally {
      await host.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("no tracked marker falls back to recent chat with a note", async () => {
    const backend = new FakeBackend();
    backend.handler = async () => "Recent summary";
    const { host, client, dataDir } = makeHost(backend, "run");
    try {
      await host.load();
      client.entriesResult = [
        { id: "11", time: "2027-01-01T00:00:01.000Z", nick: "Other", text: "recent message", login: "other" },
        { id: "12", time: "2027-01-01T00:00:02.000Z", nick: "User", text: "!tldr", login: "user" },
      ];
      expect(await host.dispatchMessage(chatEvent("!tldr", { entryId: "12" }))).toBe(true);
      await backend.waitForCalls(1);
      await client.waitForCalls(1);
      await Bun.sleep(0);
      const prompt = backend.calls[0]!.request.messages[1]!.content;
      expect(prompt).toContain("recent message");
      expect(prompt).not.toContain("!tldr");
      const reply = String(client.calls[0]!.text);
      expect(reply).toContain("couldn't find your last chat message");
      expect(reply).toContain("TL;DR:");
      expect(reply).toContain("Recent summary");
      expect(JSON.parse(readFileSync(path.join(dataDir, "plugins", "tldr", "tldr-state.json"), "utf8")).markers["c1:uid:5"]).toBe("12");
    } finally {
      await host.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("no tracked marker scans recent entries for the sender's previous message", async () => {
    const backend = new FakeBackend();
    backend.handler = async () => "Found previous user";
    const { host, client, dataDir } = makeHost(backend, "run");
    try {
      await host.load();
      client.entriesResult = [
        { id: "10", time: "2027-01-01T00:00:00.000Z", nick: "User", text: "my previous message", login: "user" },
        { id: "11", time: "2027-01-01T00:00:01.000Z", nick: "Other", text: "message after me", login: "other" },
        { id: "12", time: "2027-01-01T00:00:02.000Z", nick: "User", text: "!tldr", login: "user" },
      ];
      expect(await host.dispatchMessage(chatEvent("!tldr", { entryId: "12" }))).toBe(true);
      await backend.waitForCalls(1);
      await client.waitForCalls(1);
      await Bun.sleep(0);
      const prompt = backend.calls[0]!.request.messages[1]!.content;
      expect(prompt).toContain("message after me");
      expect(prompt).not.toContain("my previous message");
      expect(prompt).not.toContain("!tldr");
      const reply = String(client.calls[0]!.text);
      expect(reply).not.toContain("couldn't find your last chat message");
      expect(reply).toContain("TL;DR:");
      expect(JSON.parse(readFileSync(path.join(dataDir, "plugins", "tldr", "tldr-state.json"), "utf8")).markers["c1:uid:5"]).toBe("12");
    } finally {
      await host.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("dry-run host can load without an injected LLM backend", async () => {
    const { host, client, dataDir } = makeHost(undefined, "dry-run", { BOT_LLM_MODEL: "" });
    try {
      await host.load();
      expect(await host.dispatchMessage(chatEvent("!tldr offline"))).toBe(true);
      expect(client.calls).toHaveLength(0);
    } finally {
      await host.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("aborts a background summary when the plugin host disposes", async () => {
    const backend = new FakeBackend();
    let signal: AbortSignal | undefined;
    backend.handler = async (_preset, request) => {
      signal = request.signal;
      return new Promise<string>((_resolve, reject) => {
        request.signal?.addEventListener("abort", () => reject(new LlmError("aborted", "aborted")), { once: true });
      });
    };
    const { host, client, dataDir } = makeHost(backend, "run");
    try {
      await host.load();
      expect(await host.dispatchMessage(chatEvent("!tldr wait"))).toBe(true);
      await backend.waitForCalls(1);
      await host.dispose();
      expect(signal?.aborted).toBe(true);
      expect(client.calls).toHaveLength(0);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
