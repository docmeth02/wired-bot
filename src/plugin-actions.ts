import { AsyncLocalStorage } from "node:async_hooks";
import { WiredError, type BoardInfo, type OutgoingAttribute, type WiredClient } from "@wired/client";
import type { BotBudgets } from "./budget.ts";
import type { BotConfig } from "./config.ts";
import type { Logger } from "./log.ts";
import type {
  PluginActions,
  PluginAttachedPicture,
  PluginBoardCreateResult,
  PluginBoardEditResult,
  PluginEntriesResult,
  PluginEntry,
  PluginMessageEvent,
  PluginMode,
  PluginReadEntriesOptions,
  PluginSendOptions,
  PluginSendResult,
} from "./plugin.ts";
import { sanitizeWiredText } from "./style-adapter.ts";

export interface PluginActionsOptions {
  name: string;
  mode: PluginMode;
  config: BotConfig;
  client: WiredClient;
  budgets: BotBudgets;
  logger: Logger;
}

const actionSignal = new AsyncLocalStorage<AbortSignal>();
const BOARD_ATTRIBUTE_NAMES: Record<string, true> = {
  about: true,
  bulletin: true,
  news: true,
  public: true,
  write: true,
  answer: true,
  position: true,
  topics: true,
  last: true,
  unread: true,
  closed: true,
  access: true,
};

function validateBoardAttributes(attributes: OutgoingAttribute[]): void {
  for (const attribute of attributes) {
    const [name, value] = attribute;
    if (BOARD_ATTRIBUTE_NAMES[name] !== true) {
      throw new WiredError("INVALID_ARGUMENT", `Unsupported board attribute: ${name}`);
    }
    if (typeof value !== "string") {
      throw new WiredError("INVALID_ARGUMENT", `Board attribute ${name} must be a string`);
    }
  }
}

function resolveBoardFromList(
  boards: BoardInfo[],
  name: string,
  attributes: OutgoingAttribute[],
): BoardInfo | undefined {
  const about = attributes.find(([key]) => key === "about")?.[1];
  if (about !== undefined) {
    const markerMatch = boards.find((board) => board.name === name && board.about === about);
    if (markerMatch) return markerMatch;
    return boards.find((board) => board.about === about);
  }
  return boards.find((board) => board.name === name);
}

/** Run plugin work with the dispatch timeout signal inherited by ctx.actions calls. */
export function runWithPluginSignal<T>(signal: AbortSignal, fn: () => T | Promise<T>): T | Promise<T> {
  return actionSignal.run(signal, fn);
}

export function currentPluginSignal(): AbortSignal | undefined {
  return actionSignal.getStore();
}

function assertActive(signal: AbortSignal | undefined = currentPluginSignal()): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  throw new WiredError("PLUGIN_TIMEOUT", "Plugin action aborted");
}

function validateReadEntriesOptions(options: PluginReadEntriesOptions | undefined): {
  after?: string;
  before?: string;
  limit: number;
  signal?: AbortSignal;
} {
  const after = options?.after;
  const before = options?.before;
  const limit = options?.limit ?? 50;
  if (after !== undefined && !/^(?:0|[1-9]\d{0,18})$/.test(after)) {
    throw new WiredError("INVALID_ARGUMENT", "after must be 0 or a decimal entry id");
  }
  if (before !== undefined && !/^[1-9]\d{0,18}$/.test(before)) {
    throw new WiredError("INVALID_ARGUMENT", "before must be a decimal entry id");
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new WiredError("INVALID_ARGUMENT", "limit must be an integer between 1 and 200");
  }
  return {
    ...(after !== undefined ? { after } : {}),
    ...(before !== undefined ? { before } : {}),
    limit,
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
  };
}

function sanitizePluginEntry(
  entry: { id: string; time: string; nick: string; text: string; login: string; edited?: string; deleted?: boolean; reply?: string },
  senderLogin: string | undefined,
  botLogin: string,
): PluginEntry {
  const login = entry.login.toLowerCase();
  return {
    id: entry.id,
    time: entry.time,
    nick: entry.nick,
    text: entry.text,
    ...(entry.edited !== undefined ? { edited: entry.edited } : {}),
    ...(entry.deleted ? { deleted: true } : {}),
    ...(entry.reply !== undefined ? { reply: entry.reply } : {}),
    self: login === botLogin,
    fromYou: senderLogin !== undefined && login === senderLogin,
  };
}

function hasTextOrPictures(text: string, pictureCount: number): void {
  if (text.trim().length === 0 && pictureCount === 0) {
    throw new WiredError("INVALID_ARGUMENT", "Message text is empty and no pictures were provided");
  }
}

export function createPluginActions(options: PluginActionsOptions): PluginActions {
  const { name, mode, config, client, budgets, logger } = options;
  const dryRun = mode === "dry-run";

  const assertWriteAllowed = (action: string): void => {
    if (!config.allowWrite) {
      throw new WiredError("WRITE_DISABLED", `Wired writes are disabled (WIRED_ALLOW_WRITE=0); plugin ${name} tried ${action}`);
    }
  };

  const logDryRun = (action: string, meta: Record<string, unknown>): void => {
    logger.info("plugin dry-run would write", { plugin: name, action, ...meta });
  };

  const uploadPictures = async (pictures: PluginSendOptions["pictures"]): Promise<string[]> => {
    if (!pictures || pictures.length === 0) return [];
    assertActive();
    if (!client.hasCapability("pictures")) {
      throw new WiredError("CAPABILITY_UNAVAILABLE", "Pictures need the Wired pictures capability");
    }
    const ids: string[] = [];
    for (const picture of pictures) {
      assertActive();
      if (!picture.name || picture.data.length === 0) {
        throw new WiredError("INVALID_ARGUMENT", "Picture name must be non-empty and data must not be empty");
      }
      const attached = await client.attachPicture(picture.name, picture.data);
      ids.push(attached.picture);
      assertActive();
    }
    return ids;
  };

  const buildAttributes = async (
    options: PluginSendOptions | undefined,
    allowReply: boolean,
  ): Promise<OutgoingAttribute[]> => {
    const pictures = options?.pictures ?? [];
    const kind = options?.kind ?? "say";
    if (kind === "me" && pictures.length > 0) {
      throw new WiredError("INVALID_ARGUMENT", "ME actions cannot carry pictures");
    }
    assertActive();
    const attributes: OutgoingAttribute[] = [...(options?.attributes ?? [])];
    if (allowReply && options?.replyEntryId !== undefined) {
      if (!client.hasCapabilityVersion("change", 2)) {
        throw new WiredError("CAPABILITY_UNAVAILABLE", "Reply needs Wired change capability version 2");
      }
      attributes.push(["reply", options.replyEntryId]);
    }
    if (pictures.length > 0 && !dryRun) {
      const pictureIds = await uploadPictures(pictures);
      attributes.push(["pictures", pictureIds.join("\x1d")]);
    } else if (pictures.length > 0 && dryRun) {
      // Validation only; no upload happens in dry-run.
      if (!client.hasCapability("pictures")) {
        throw new WiredError("CAPABILITY_UNAVAILABLE", "Pictures need the Wired pictures capability");
      }
    }
    return attributes;
  };

  const resolveBoardEntryId = async (conversation: string, text: string): Promise<string | undefined> => {
    if (!client.hasCapability("entries")) return undefined;
    try {
      const page = await client.entries(conversation, { limit: 5, sort: "last" });
      const matches = page.entries.filter((entry) => entry.text === text);
      return matches[matches.length - 1]?.id;
    } catch (error) {
      logger.debug("plugin board entry id fallback failed", {
        action: "writeBoard",
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  };

  const send = async (
    action: "sendChat" | "sendPrivate" | "writeBoard",
    target: { chatId?: number; userId?: number; conversation?: string },
    rawText: string,
    sendOptions: PluginSendOptions | undefined,
    allowReply: boolean,
  ): Promise<PluginSendResult> => {
    assertActive();
    const kind = sendOptions?.kind ?? "say";
    const safeText = sanitizeWiredText(rawText);
    const pictures = sendOptions?.pictures ?? [];
    hasTextOrPictures(safeText, pictures.length);
    if (kind === "me" && pictures.length > 0) {
      throw new WiredError("INVALID_ARGUMENT", "ME actions cannot carry pictures");
    }
    if (dryRun) {
      if (pictures.length > 0 && !client.hasCapability("pictures")) {
        throw new WiredError("CAPABILITY_UNAVAILABLE", "Pictures need the Wired pictures capability");
      }
      if (allowReply && sendOptions?.replyEntryId !== undefined && !client.hasCapabilityVersion("change", 2)) {
        throw new WiredError("CAPABILITY_UNAVAILABLE", "Reply needs Wired change capability version 2");
      }
      logDryRun(action, {
        ...target,
        bytes: Buffer.byteLength(safeText, "utf8"),
        pictures: pictures.length,
      });
      return { dryRun: true, ...(pictures.length > 0 ? { pictureIds: [] } : {}) };
    }
    assertWriteAllowed(action);
    await budgets.write.acquire(currentPluginSignal());
    assertActive();
    const attributes = await buildAttributes(sendOptions, allowReply);
    assertActive();
    if (action === "sendChat") {
      const result = await client.sendChat(target.chatId!, safeText, kind, attributes);
      return result.id !== undefined ? { id: result.id } : {};
    }
    if (action === "sendPrivate") {
      await client.sendPrivate(target.userId!, safeText, attributes);
      return {};
    }
    const result = await client.writeBoard(target.conversation!, safeText, attributes);
    const id = result.id ?? result.entry?.id ?? (await resolveBoardEntryId(target.conversation!, safeText));
    if (id === undefined) {
      throw new WiredError("ENTRY_NOT_FOUND", "Board write succeeded but the created entry id could not be resolved");
    }
    return { id };
  };

  return {
    async sendChat(chatId, text, sendOptions) {
      return send("sendChat", { chatId }, text, sendOptions, true);
    },
    async sendPrivate(userId, text, sendOptions) {
      if (sendOptions?.kind === "me") {
        throw new WiredError("INVALID_ARGUMENT", "Private messages do not support ME actions");
      }
      if (sendOptions?.replyEntryId !== undefined) {
        throw new WiredError("INVALID_ARGUMENT", "Private messages do not support replyEntryId");
      }
      return send("sendPrivate", { userId }, text, sendOptions, false);
    },
    async writeBoard(conversation, text, sendOptions) {
      return send("writeBoard", { conversation }, text, sendOptions, true);
    },
    async createBoard(boardName, attributes = []): Promise<PluginBoardCreateResult> {
      assertActive();
      const safeName = boardName.trim();
      if (!safeName || /[\u0000-\u001F\u007F-\u009F]/.test(safeName)) {
        throw new WiredError("INVALID_ARGUMENT", "Board name must be non-empty without control characters");
      }
      validateBoardAttributes(attributes);
      if (!client.hasCapability("boards")) {
        throw new WiredError("CAPABILITY_UNAVAILABLE", "Boards need the Wired boards capability");
      }
      if (dryRun) {
        logDryRun("createBoard", { name: safeName, attributeNames: attributes.map(([key]) => key) });
        return { dryRun: true };
      }
      assertWriteAllowed("createBoard");
      await budgets.write.acquire(currentPluginSignal());
      assertActive();
      const result = await client.createBoard(safeName, attributes);
      let board = result.board;
      let id = result.id ?? board?.id;
      if (id === undefined) {
        const boards = await client.boards();
        board = resolveBoardFromList(boards, safeName, attributes);
        id = board?.id;
      }
      if (id === undefined) {
        throw new WiredError("BOARD_NOT_FOUND", `Board "${safeName}" was created but its id could not be resolved`);
      }
      return { id, ...(board !== undefined ? { board } : {}) };
    },
    async editBoard(boardId, attributes = []): Promise<PluginBoardEditResult> {
      assertActive();
      validateBoardAttributes(attributes);
      if (!client.hasCapability("boards")) {
        throw new WiredError("CAPABILITY_UNAVAILABLE", "Boards need the Wired boards capability");
      }
      if (dryRun) {
        logDryRun("editBoard", { boardId, attributeNames: attributes.map(([key]) => key) });
        return { dryRun: true };
      }
      assertWriteAllowed("editBoard");
      await budgets.edit.acquire(currentPluginSignal());
      assertActive();
      const result = await client.editBoard(boardId, attributes);
      return result.board !== undefined ? { board: result.board } : {};
    },
    async reply(event: PluginMessageEvent, text, sendOptions) {
      if (event.source === "chat") {
        if (event.chatId === undefined) throw new WiredError("INVALID_ARGUMENT", "Chat event has no chatId");
        const replyEntryId =
          sendOptions?.replyEntryId ??
          (event.entryId !== undefined && client.hasCapabilityVersion("change", 2) ? event.entryId : undefined);
        return send(
          "sendChat",
          { chatId: event.chatId },
          text,
          replyEntryId !== undefined ? { ...sendOptions, replyEntryId } : sendOptions,
          true,
        );
      }
      if (event.source === "dm") {
        if (event.userId === undefined) throw new WiredError("INVALID_ARGUMENT", "DM event has no userId");
        return send("sendPrivate", { userId: event.userId }, text, sendOptions, false);
      }
      if (event.source === "board") {
        const replyEntryId =
          sendOptions?.replyEntryId ??
          (event.entryId !== undefined && client.hasCapabilityVersion("change", 2) ? event.entryId : undefined);
        return send(
          "writeBoard",
          { conversation: event.conversation },
          text,
          replyEntryId !== undefined ? { ...sendOptions, replyEntryId } : sendOptions,
          true,
        );
      }
      throw new WiredError("INVALID_ARGUMENT", `News events have no reply target; use actions.send... explicitly`);
    },
    async editEntry(entryId, text, attributes = []) {
      assertActive();
      const safeText = sanitizeWiredText(text);
      if (dryRun) {
        logDryRun("editEntry", { entryId, bytes: Buffer.byteLength(safeText, "utf8") });
        return;
      }
      assertWriteAllowed("editEntry");
      await budgets.edit.acquire(currentPluginSignal());
      assertActive();
      await client.editEntry(entryId, safeText, attributes);
    },
    async deleteEntry(entryId) {
      assertActive();
      if (dryRun) {
        logDryRun("deleteEntry", { entryId });
        return;
      }
      assertWriteAllowed("deleteEntry");
      await budgets.write.acquire(currentPluginSignal());
      assertActive();
      await client.deleteEntry(entryId);
    },
    async react(entryId, emoji) {
      assertActive();
      if (dryRun) {
        logDryRun("react", { entryId, emojiLength: emoji.length });
        return;
      }
      assertWriteAllowed("react");
      await budgets.reaction.acquire(currentPluginSignal());
      assertActive();
      await client.react(entryId, emoji, true);
    },
    async uploadPicture(pictureName, data): Promise<PluginAttachedPicture> {
      assertActive();
      if (data.length === 0 || !pictureName) {
        throw new WiredError("INVALID_ARGUMENT", "Picture name must be non-empty and data must not be empty");
      }
      if (dryRun) {
        logDryRun("uploadPicture", { name: pictureName, bytes: data.length });
        return { picture: "dry-run", size: data.length, dryRun: true };
      }
      assertWriteAllowed("uploadPicture");
      await budgets.write.acquire(currentPluginSignal());
      assertActive();
      const attached = await client.attachPicture(pictureName, data);
      return {
        picture: attached.picture,
        ...(attached.type !== undefined ? { type: attached.type } : {}),
        size: attached.size,
        ...(attached.name !== undefined ? { name: attached.name } : {}),
        ...(attached.width !== undefined ? { width: attached.width } : {}),
        ...(attached.height !== undefined ? { height: attached.height } : {}),
      };
    },
    async downloadPicture(id) {
      assertActive();
      return client.getPicture(id);
    },
    async readEntries(event: PluginMessageEvent, options?: PluginReadEntriesOptions): Promise<PluginEntriesResult> {
      const conversation = event.conversation;
      if (!/^(?:c|b|t)\d+$/.test(conversation)) {
        throw new WiredError("INVALID_ARGUMENT", "Entry reads are only available for chat, board, or topic conversations");
      }
      const validated = validateReadEntriesOptions(options);
      const signal = validated.signal ?? currentPluginSignal();
      assertActive(signal);
      if (!client.hasCapability("entries")) {
        throw new WiredError("CAPABILITY_UNAVAILABLE", "Entries need the Wired entries capability");
      }
      await budgets.pluginEntries.acquire(signal);
      assertActive(signal);
      const page = await client.entries(conversation, {
        ...(validated.after !== undefined ? { after: validated.after } : {}),
        ...(validated.before !== undefined ? { before: validated.before } : {}),
        limit: validated.limit,
      });
      assertActive(signal);
      const botLogin = config.wired.username.toLowerCase();
      const senderLogin = event.sender.login?.toLowerCase();
      return {
        entries: page.entries.map((entry) => sanitizePluginEntry(entry, senderLogin, botLogin)),
        more: page.more,
      };
    },
  };
}
