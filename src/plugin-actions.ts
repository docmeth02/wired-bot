import { AsyncLocalStorage } from "node:async_hooks";
import { WiredError, type OutgoingAttribute, type WiredClient } from "@wired/client";
import type { BotBudgets } from "./budget.ts";
import type { BotConfig } from "./config.ts";
import type { Logger } from "./log.ts";
import type {
  PluginActions,
  PluginAttachedPicture,
  PluginMessageEvent,
  PluginMode,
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

/** Run plugin work with the dispatch timeout signal inherited by ctx.actions calls. */
export function runWithPluginSignal<T>(signal: AbortSignal, fn: () => T | Promise<T>): T | Promise<T> {
  return actionSignal.run(signal, fn);
}

export function currentPluginSignal(): AbortSignal | undefined {
  return actionSignal.getStore();
}

function assertActive(): void {
  const signal = currentPluginSignal();
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  throw new WiredError("PLUGIN_TIMEOUT", "Plugin action aborted");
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
    return result.id !== undefined ? { id: result.id } : {};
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
  };
}
