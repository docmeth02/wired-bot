import { describe, expect, test } from "bun:test";
import type { EntryInfo } from "@wired/client";
import { createBudgets } from "../src/budget.ts";
import { WiredRenderer } from "../src/renderer.ts";
import { silentLogger } from "../src/log.ts";
import { BotState } from "../src/state.ts";
import { FakeClock, FakeRendererPort, makeConfig, wiredError } from "./helpers.ts";

async function waitFor(predicate: () => boolean, rounds = 2000): Promise<void> {
  for (let index = 0; index < rounds; index++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error("condition not reached");
}

function makeRenderer(
  port: FakeRendererPort,
  overrides: Record<string, string> = {},
  options: { dryRun?: boolean } = {},
) {
  const clock = new FakeClock();
  const config = makeConfig(overrides);
  const state = new BotState(":memory:", 20);
  const budgets = createBudgets(config, clock);
  const renderer = new WiredRenderer({
    port,
    config,
    budgets,
    state,
    logger: silentLogger,
    clock,
    dryRun: options.dryRun,
  });
  return { renderer, clock, config, state, budgets };
}

describe("WiredRenderer", () => {
  test("coalesces streaming updates and sends initial entry plus final edit with cadence", async () => {
    const port = new FakeRendererPort();
    const { renderer, clock } = makeRenderer(port);
    const session = renderer.createSession({
      kind: "chat",
      chatId: 1,
      editable: true,
      conversation: "c1",
      replyEntryId: "42",
    });
    session.setText("Hel");
    await waitFor(() => port.calls.some((call) => call.op === "sendChat"));
    session.setText("Hello **world**");
    await session.finish("Hello **world**");
    const send = port.calls.find((call) => call.op === "sendChat");
    const edit = port.calls.find((call) => call.op === "editEntry");
    expect(send).toBeDefined();
    expect(edit).toBeDefined();
    expect(send?.text).toBe("Hel");
    expect(send?.attributes).toEqual([["reply", "42"]]);
    expect(edit?.text).toBe("Hello world");
    expect(Array.isArray(edit?.attributes)).toBe(true);
    expect(JSON.stringify(edit?.attributes)).toContain("style");
    expect(JSON.stringify(edit?.attributes)).toContain("bold:6,5");
    expect(clock.sleeps).toContain(10);
    expect(port.calls.filter((call) => call.op === "editEntry")).toHaveLength(1);
  });

  test("sends a single final entry when output finishes before first flush", async () => {
    const port = new FakeRendererPort();
    const { renderer } = makeRenderer(port);
    const session = renderer.createSession({ kind: "chat", chatId: 1, editable: true, conversation: "c1" });
    const result = await session.finish("**hello**");
    expect(result.failed).toBeUndefined();
    expect(result.entryId).toBe("chat-1");
    expect(port.calls.filter((call) => call.op === "sendChat")).toHaveLength(1);
    expect(port.calls.filter((call) => call.op === "editEntry")).toHaveLength(0);
  });

  test("enforces shared edit budget and waits for the 28th edit in the window", async () => {
    const port = new FakeRendererPort();
    const editTimes: number[] = [];
    port.options.onEditEntry = async () => {
      editTimes.push(clock.now());
    };
    const { renderer, clock } = makeRenderer(port, {
      BOT_STREAM_CADENCE_MS: "0",
      BOT_EDIT_BUDGET_PER_WINDOW: "27",
      BOT_WINDOW_MS: "10000",
    });
    const session = renderer.createSession({ kind: "chat", chatId: 1, editable: true, conversation: "c1" });
    session.setText("0");
    await waitFor(() => port.calls.some((call) => call.op === "sendChat"));
    for (let index = 1; index <= 28; index++) {
      session.setText(`text-${index}`);
      await waitFor(() => port.calls.filter((call) => call.op === "editEntry").length >= index);
    }
    await session.finish("text-28");
    expect(editTimes).toHaveLength(28);
    expect(editTimes.slice(0, 27).every((time) => time === 0)).toBe(true);
    expect(editTimes[27]).toBeGreaterThanOrEqual(10_000);
    expect(clock.sleeps.some((sleep) => sleep >= 10_000)).toBe(true);
  });

  test("waits retry+1 on 541 and retries once with the latest text", async () => {
    let attempts = 0;
    const port = new FakeRendererPort({
      onEditEntry: async () => {
        attempts++;
        if (attempts === 1) throw wiredError(541, { retry: 2 });
      },
    });
    const { renderer, clock } = makeRenderer(port);
    const session = renderer.createSession({ kind: "chat", chatId: 1, editable: true, conversation: "c1" });
    session.setText("hello");
    await waitFor(() => port.calls.some((call) => call.op === "sendChat"));
    const result = await session.finish("hello world");
    expect(result.failed).toBeUndefined();
    expect(port.calls.filter((call) => call.op === "editEntry")).toHaveLength(2);
    expect(clock.sleeps).toContain(3000);
    const edits = port.calls.filter((call) => call.op === "editEntry");
    expect(edits.at(-1)?.text).toBe("hello world");
  });

  test("541 without retry is treated as a non-retryable refusal and continues as a new entry", async () => {
    const port = new FakeRendererPort({
      onEditEntry: async () => {
        throw wiredError(541);
      },
    });
    const { renderer } = makeRenderer(port);
    const session = renderer.createSession({ kind: "chat", chatId: 1, editable: true, conversation: "c1" });
    session.setText("Hello");
    await waitFor(() => port.calls.some((call) => call.op === "sendChat"));
    const result = await session.finish("Hello continuation");
    expect(result.failed).toBeUndefined();
    expect(result.chunks).toBe(2);
    const sends = port.calls.filter((call) => call.op === "sendChat");
    expect(sends.at(-1)?.text).toBe(" continuation");
  });

  test("546 stops editing and posts the remainder as a continuation entry", async () => {
    const port = new FakeRendererPort({
      onEditEntry: async () => {
        throw wiredError(546);
      },
    });
    const { renderer } = makeRenderer(port);
    const session = renderer.createSession({ kind: "chat", chatId: 1, editable: true, conversation: "c1" });
    session.setText("Hello");
    await waitFor(() => port.calls.some((call) => call.op === "sendChat"));
    const result = await session.finish("Hello continuation");
    expect(result.failed).toBeUndefined();
    expect(result.chunks).toBe(2);
    const sends = port.calls.filter((call) => call.op === "sendChat");
    expect(sends).toHaveLength(2);
    expect(sends[0].text).toBe("Hello");
    expect(sends[1].text).toBe(" continuation");
    expect(port.calls.filter((call) => call.op === "editEntry")).toHaveLength(1);
  });

  test("OUTCOME_UNKNOWN reconciles via entries before treating edit as applied", async () => {
    const entry: EntryInfo = {
      conversation: "c1",
      id: "chat-1",
      type: "say",
      time: "2026-01-01T00:00:00Z",
      nick: "wiredbot",
      login: "bot",
      text: "hello world",
    };
    const port = new FakeRendererPort({
      onEditEntry: async () => {
        throw wiredError("OUTCOME_UNKNOWN");
      },
      onEntries: async () => [entry],
    });
    const { renderer } = makeRenderer(port);
    const session = renderer.createSession({ kind: "chat", chatId: 1, editable: true, conversation: "c1" });
    session.setText("hello");
    await waitFor(() => port.calls.some((call) => call.op === "sendChat"));
    const result = await session.finish("hello world");
    expect(result.failed).toBeUndefined();
    expect(port.calls.some((call) => call.op === "entries")).toBe(true);
    expect(port.calls.filter((call) => call.op === "editEntry")).toHaveLength(1);
  });

  test("splits long final output into continuation entries", async () => {
    const port = new FakeRendererPort({ maxTextBytes: 10, lineLimit: 10 });
    const { renderer } = makeRenderer(port);
    const session = renderer.createSession({
      kind: "chat",
      chatId: 1,
      editable: true,
      conversation: "c1",
      replyEntryId: "7",
    });
    const result = await session.finish("line one\nline two");
    expect(result.chunks).toBe(2);
    const sends = port.calls.filter((call) => call.op === "sendChat");
    expect(sends.map((call) => call.text)).toEqual(["line one", "line two"]);
    expect(sends[0].attributes).toEqual([["reply", "7"]]);
    expect(sends[1].attributes).toEqual([]);
  });

  test("non-editable chat rooms send one complete message without reply attributes", async () => {
    const port = new FakeRendererPort();
    const { renderer } = makeRenderer(port);
    const session = renderer.createSession({ kind: "chat", chatId: 2, editable: false, conversation: "c2" });
    await session.finish("room reply");
    expect(port.calls.filter((call) => call.op === "sendChat")).toHaveLength(1);
    expect(port.calls[0]).toMatchObject({ op: "sendChat", chatId: 2, text: "room reply", attributes: [] });
    expect(port.calls.some((call) => call.op === "editEntry")).toBe(false);
  });

  test("private messages are sent once in full without edits or streaming", async () => {
    const port = new FakeRendererPort();
    const { renderer } = makeRenderer(port);
    const session = renderer.createSession({ kind: "dm", userId: 9, conversation: "dm:9" });
    session.setText("part");
    await Promise.resolve();
    const result = await session.finish("**full** reply");
    expect(result.failed).toBeUndefined();
    expect(port.calls.filter((call) => call.op === "sendPrivate")).toHaveLength(1);
    expect(port.calls[0]).toMatchObject({ op: "sendPrivate", userId: 9, text: "full reply" });
    expect(port.calls.some((call) => call.op === "editEntry")).toBe(false);
  });

  test("news posts are truncated with a marker within limits", async () => {
    const port = new FakeRendererPort({ maxTextBytes: 60, lineLimit: 5 });
    const { renderer } = makeRenderer(port);
    const session = renderer.createSession({ kind: "news", conversation: "news" });
    const result = await session.finish("word ".repeat(80).trim());
    expect(result.failed).toBeUndefined();
    const posts = port.calls.filter((call) => call.op === "postNews");
    expect(posts).toHaveLength(1);
    expect(Buffer.byteLength(String(posts[0].text), "utf8")).toBeLessThanOrEqual(60);
    expect(String(posts[0].text)).toContain("truncated");
  });

  test("dry-run performs no port writes and requires no write gate", async () => {
    const port = new FakeRendererPort();
    const { renderer } = makeRenderer(port, { BOT_ALLOW_WRITE: "0" }, { dryRun: true });
    const session = renderer.createSession({ kind: "chat", chatId: 1, editable: true, conversation: "c1" });
    const result = await session.finish("hello");
    expect(result.dryRun).toBe(true);
    expect(port.calls).toHaveLength(0);
  });

  test("rejects non-dry-run renderer when writes are disabled", () => {
    const port = new FakeRendererPort();
    expect(() => makeRenderer(port, { BOT_ALLOW_WRITE: "0" })).toThrow();
  });

  test("reaction ack uses reaction budget and skips when capability is absent", async () => {
    const port = new FakeRendererPort();
    const { renderer, clock } = makeRenderer(port, { BOT_REACTION_BUDGET: "1", BOT_WINDOW_MS: "5000" });
    await renderer.ackReaction("entry-1", "👀");
    await renderer.ackReaction("entry-2", "👀");
    expect(port.calls.filter((call) => call.op === "react")).toHaveLength(2);
    expect(clock.sleeps.some((sleep) => sleep >= 5000)).toBe(true);

    const noReactPort = new FakeRendererPort({ canReact: false });
    const { renderer: noReactRenderer } = makeRenderer(noReactPort);
    await noReactRenderer.ackReaction("entry-1", "👀");
    expect(noReactPort.calls).toHaveLength(0);
  });
});
