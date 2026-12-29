import { describe, expect, test } from "bun:test";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BotState } from "../src/state.ts";

describe("BotState", () => {
  test("settings and bounded message tail with entry updates", () => {
    const state = new BotState(":memory:", 3);
    state.setSetting("runtime", { enabled: false });
    expect(state.getSetting("runtime")).toEqual({ enabled: false });
    state.deleteSetting("runtime");
    expect(state.getSetting("runtime")).toBeUndefined();

    const ids: number[] = [];
    for (let index = 0; index < 5; index++) {
      ids.push(
        state.recordMessage({
          conversation: "c1",
          entryId: String(index + 1),
          senderUid: index + 1,
          senderNick: `u${index + 1}`,
          kind: "chat",
          text: `message ${index + 1}`,
          at: `2026-01-01T00:00:0${index}Z`,
        }),
      );
    }
    const tail = state.getMessages("c1", 10);
    expect(tail.map((message) => message.text)).toEqual(["message 3", "message 4", "message 5"]);
    expect(tail.map((message) => message.senderNick)).toEqual(["u3", "u4", "u5"]);

    state.recordMessage({
      conversation: "c1",
      entryId: "5",
      senderUid: 5,
      senderNick: "u5",
      kind: "chat",
      text: "edited 5",
      at: "2026-01-01T00:00:09Z",
    });
    expect(state.getMessages("c1", 10).filter((message) => message.entryId === "5")).toHaveLength(1);
    expect(state.getMessages("c1", 10).at(-1)?.text).toBe("edited 5");
    state.recordMessage({
      conversation: "c1",
      entryId: "5",
      senderNick: "u5",
      kind: "chat",
      text: "edited again 5",
      at: "2026-01-01T00:00:10Z",
    });
    expect(state.getMessages("c1", 10).at(-1)?.senderUid).toBe(5);
    expect(state.getMessagesUpTo("c1", ids[3], 10).map((message) => message.text)).toEqual([
      "message 3",
      "message 4",
    ]);
  });

  test("event dedupe, own entries, and last entry tracking", () => {
    const state = new BotState(":memory:", 10);
    expect(state.markProcessed("key-1")).toBe(true);
    expect(state.markProcessed("key-1")).toBe(false);
    expect(state.markProcessed("key-2")).toBe(true);

    state.addOwnEntry("100", "c1", "sent");
    expect(state.isOwnEntry("100")).toBe(true);
    expect(state.getOwnEntryIds("c1")).toEqual(["100"]);
    state.setLastEntryId("c1", "99");
    expect(state.getLastEntryId("c1")).toBe("99");
    expect(state.getTrackedConversations()).toContain("c1");
  });

  test("private chat joins, invite rate accounting, eviction listing, and removal", () => {
    const state = new BotState(":memory:", 10);
    expect(state.joinPrivateChat(5, 10, 1000)).toBe(true);
    expect(state.joinPrivateChat(5, 11, 2000)).toBe(false);
    expect(state.joinPrivateChat(6, 10, 3000)).toBe(true);
    expect(state.listPrivateChats()).toEqual([5, 6]);
    expect(state.countJoinsSince(0)).toBe(2);
    expect(state.lastJoinByInviterSince(10, 0)).toBe(3000);
    expect(state.lastJoinByInviterSince(99, 0)).toBeUndefined();
    state.touchPrivateChat(5, 9000);
    expect(state.listPrivateChatsByActivity().map((entry) => entry.chatId)).toEqual([6, 5]);
    state.removePrivateChat(6);
    expect(state.listPrivateChats()).toEqual([5]);
  });

  test("audit records metadata without content bodies and news dedupe works", () => {
    const state = new BotState(":memory:", 10);
    state.audit({
      actorUid: 7,
      actorLogin: "admin",
      command: "instruction.set",
      changedFields: ["instruction"],
      contentLength: 12,
      contentHash: "abc123",
    });
    const audit = state.getAudit();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actorUid: 7,
      actorLogin: "admin",
      command: "instruction.set",
      changedFields: ["instruction"],
      contentLength: 12,
      contentHash: "abc123",
    });
    expect("content" in audit[0]).toBe(false);

    expect(state.hasNewsSeen("hash1")).toBe(false);
    expect(state.markNewsSeen("hash1", "own-text")).toBe(true);
    expect(state.hasNewsSeen("hash1")).toBe(true);
    expect(state.markNewsSeen("hash1", "own-text")).toBe(false);
  });

  test("prunes expired processed, news_seen, and joins rows", () => {
    const state = new BotState(":memory:", 10);
    const oldIso = new Date(1000).toISOString();
    state.markProcessed("old", oldIso);
    state.markProcessed("new", new Date(50 * 24 * 60 * 60 * 1000).toISOString());
    state.markNewsSeen("old-news", "own-text", oldIso);
    state.markNewsSeen("new-news", "own-text", new Date(50 * 24 * 60 * 60 * 1000).toISOString());
    state.joinPrivateChat(5, 7, 1000);
    state.joinPrivateChat(6, 7, 50 * 24 * 60 * 60 * 1000);
    state.prune(50 * 24 * 60 * 60 * 1000);
    expect(state.markProcessed("old")).toBe(true);
    expect(state.markProcessed("new")).toBe(false);
    expect(state.hasNewsSeen("old-news")).toBe(false);
    expect(state.hasNewsSeen("new-news")).toBe(true);
    expect(state.countJoinsSince(0)).toBe(1);
  });

  test("file-backed state is chmod 0600", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wired-bot-state-"));
    const file = path.join(dir, "state.db");
    const state = new BotState(file, 5);
    state.setSetting("k", "v");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    state.close();
  });
});
