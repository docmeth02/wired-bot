import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { BotPlugin, PluginContext, PluginMessageEvent } from "../plugin.ts";

type ReminderSource = "chat" | "dm" | "board";

interface Reminder {
  id: string;
  owner: string;
  source: ReminderSource;
  conversation: string;
  chatId?: number;
  userId?: number;
  text: string;
  dueAt: number;
  createdAt: number;
  nextAttemptAt?: number;
}

const MAX_REMINDERS_PER_OWNER = 20;
const MAX_REMINDER_TEXT_BYTES = 1000;
const MAX_DURATION_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_DURATION_MS = 1000;
const RETRY_DELAY_MS = 30_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

function ownerKey(sender: PluginMessageEvent["sender"]): string {
  if (sender.uid !== undefined) return `uid:${sender.uid}`;
  if (sender.login !== undefined) return `login:${sender.login.toLowerCase()}`;
  return `nick:${sender.nick.toLowerCase()}`;
}

function parseDuration(raw: string): number | undefined {
  const match = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i.exec(raw);
  if (!match || raw.length === 0) return undefined;
  if (!match.slice(1).some((part) => part !== undefined)) return undefined;
  const days = Number(match[1] ?? 0);
  const hours = Number(match[2] ?? 0);
  const minutes = Number(match[3] ?? 0);
  const seconds = Number(match[4] ?? 0);
  const total = ((days * 24 + hours) * 60 + minutes) * 60 * 1000 + seconds * 1000;
  if (!Number.isFinite(total) || total < MIN_DURATION_MS || total > MAX_DURATION_MS) return undefined;
  return total;
}

function formatDuration(ms: number): string {
  if (ms <= 0) return "now";
  const units: Array<[string, number]> = [
    ["d", 86_400_000],
    ["h", 3_600_000],
    ["m", 60_000],
    ["s", 1000],
  ];
  const parts: string[] = [];
  let remaining = ms;
  for (const [label, size] of units) {
    const count = Math.floor(remaining / size);
    if (count > 0) {
      parts.push(`${count}${label}`);
      remaining -= count * size;
    }
    if (parts.length === 2) break;
  }
  return parts.join(" ");
}

function loadReminders(filePath: string, context: PluginContext): Reminder[] {
  if (!existsSync(filePath)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!Array.isArray(parsed)) return [];
    const reminders: Reminder[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      if (
        !("id" in item) ||
        !("owner" in item) ||
        !("source" in item) ||
        !("conversation" in item) ||
        !("text" in item) ||
        !("dueAt" in item) ||
        !("createdAt" in item)
      ) {
        continue;
      }
      if (
        typeof item.id !== "string" ||
        typeof item.owner !== "string" ||
        typeof item.conversation !== "string" ||
        typeof item.text !== "string" ||
        typeof item.dueAt !== "number" ||
        !Number.isFinite(item.dueAt) ||
        typeof item.createdAt !== "number" ||
        !Number.isFinite(item.createdAt)
      ) {
        continue;
      }
      if (item.source !== "chat" && item.source !== "dm" && item.source !== "board") continue;
      const reminder: Reminder = {
        id: item.id,
        owner: item.owner,
        source: item.source,
        conversation: item.conversation,
        text: item.text,
        dueAt: item.dueAt,
        createdAt: item.createdAt,
      };
      if ("chatId" in item && typeof item.chatId === "number" && Number.isFinite(item.chatId)) {
        reminder.chatId = item.chatId;
      }
      if ("userId" in item && typeof item.userId === "number" && Number.isFinite(item.userId)) {
        reminder.userId = item.userId;
      }
      if (
        "nextAttemptAt" in item &&
        typeof item.nextAttemptAt === "number" &&
        Number.isFinite(item.nextAttemptAt)
      ) {
        reminder.nextAttemptAt = item.nextAttemptAt;
      }
      reminders.push(reminder);
    }
    return reminders;
  } catch (error) {
    context.logger.warn("could not read reminders file", { error: error instanceof Error ? error.message : String(error) });
    return [];
  }
}

function saveReminders(filePath: string, reminders: Reminder[]): void {
  const temp = `${filePath}.tmp`;
  writeFileSync(temp, JSON.stringify(reminders, null, 2));
  renameSync(temp, filePath);
}

const reminderPlugin: BotPlugin = {
  name: "reminder",
  version: "1.0.0",
  description: "Creates persistent reminders with !remind <duration> <text>.",
  setup(context) {
    const filePath = path.join(context.dataDir, "reminders.json");
    let reminders = loadReminders(filePath, context);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    let firing = false;

    const deliver = async (reminder: Reminder): Promise<void> => {
      const text = `⏰ Reminder: ${reminder.text}`;
      if (reminder.source === "chat" && reminder.chatId !== undefined) {
        await context.actions.sendChat(reminder.chatId, text);
        return;
      }
      if (reminder.source === "dm" && reminder.userId !== undefined) {
        await context.actions.sendPrivate(reminder.userId, text);
        return;
      }
      if (reminder.source === "board") {
        await context.actions.writeBoard(reminder.conversation, text);
        return;
      }
      throw new Error("Reminder target is no longer valid");
    };

    const schedule = (): void => {
      if (disposed) return;
      clearTimeout(timer);
      timer = undefined;
      if (reminders.length === 0) return;
      let next = Number.POSITIVE_INFINITY;
      for (const reminder of reminders) {
        const at = Math.max(reminder.dueAt, reminder.nextAttemptAt ?? 0);
        if (at < next) next = at;
      }
      if (!Number.isFinite(next)) return;
      const delay = Math.max(0, Math.min(MAX_TIMER_DELAY_MS, next - Date.now()));
      timer = setTimeout(() => {
        timer = undefined;
        void fireDue();
      }, delay);
      timer.unref?.();
    };

    const fireDue = async (): Promise<void> => {
      if (disposed || firing) return;
      firing = true;
      let changed = false;
      try {
        const now = Date.now();
        const due = reminders.filter((reminder) => Math.max(reminder.dueAt, reminder.nextAttemptAt ?? 0) <= now);
        for (const reminder of due) {
          if (disposed) break;
          try {
            await deliver(reminder);
            reminders = reminders.filter((item) => item.id !== reminder.id);
            changed = true;
          } catch (error) {
            context.logger.warn("reminder delivery failed", {
              id: reminder.id,
              error: error instanceof Error ? error.message : String(error),
            });
            const current = reminders.find((item) => item.id === reminder.id);
            if (current) {
              current.nextAttemptAt = Date.now() + RETRY_DELAY_MS;
              changed = true;
            }
          }
        }
        if (changed) saveReminders(filePath, reminders);
      } finally {
        firing = false;
        schedule();
      }
    };

    const listOwn = async (event: PluginMessageEvent): Promise<void> => {
      const owner = ownerKey(event.sender);
      const owned = reminders
        .filter((reminder) => reminder.owner === owner)
        .sort((left, right) => left.dueAt - right.dueAt);
      if (owned.length === 0) {
        await context.actions.reply(event, "No upcoming reminders.");
        return;
      }
      const now = Date.now();
      const lines = ["Upcoming reminders:"];
      for (const reminder of owned.slice(0, MAX_REMINDERS_PER_OWNER)) {
        const due = Math.max(reminder.dueAt, reminder.nextAttemptAt ?? 0);
        lines.push(`- ${reminder.id} in ${formatDuration(due - now)}: ${reminder.text}`);
      }
      await context.actions.reply(event, lines.join("\n"));
    };

    const create = async (event: PluginMessageEvent, args: string): Promise<void> => {
      if (event.source === "news") {
        await context.actions.reply(event, "Reminders are not supported on news posts.");
        return;
      }
      const space = args.search(/\s/);
      if (space === -1) {
        await context.actions.reply(event, "Usage: !remind <duration> <text>, e.g. !remind 2h check the build");
        return;
      }
      const durationToken = args.slice(0, space);
      const text = args.slice(space + 1).trim();
      const duration = parseDuration(durationToken);
      if (duration === undefined) {
        await context.actions.reply(event, "Invalid duration. Use forms like 30m, 2h, 1d (max 30d).");
        return;
      }
      if (!text) {
        await context.actions.reply(event, "Usage: !remind <duration> <text>");
        return;
      }
      if (Buffer.byteLength(text, "utf8") > MAX_REMINDER_TEXT_BYTES) {
        await context.actions.reply(event, `Reminder text exceeds ${MAX_REMINDER_TEXT_BYTES} bytes.`);
        return;
      }
      const owner = ownerKey(event.sender);
      if (reminders.filter((reminder) => reminder.owner === owner).length >= MAX_REMINDERS_PER_OWNER) {
        await context.actions.reply(event, `You already have ${MAX_REMINDERS_PER_OWNER} upcoming reminders.`);
        return;
      }
      let id = randomUUID().replaceAll("-", "").slice(0, 8);
      while (reminders.some((reminder) => reminder.id === id)) {
        id = randomUUID().replaceAll("-", "").slice(0, 8);
      }
      const now = Date.now();
      const reminder: Reminder = {
        id,
        owner,
        source: event.source,
        conversation: event.conversation,
        text,
        dueAt: now + duration,
        createdAt: now,
        ...(event.source === "chat" && event.chatId !== undefined ? { chatId: event.chatId } : {}),
        ...(event.source === "dm" && event.userId !== undefined ? { userId: event.userId } : {}),
      };
      if (event.source === "chat" && reminder.chatId === undefined) {
        await context.actions.reply(event, "Cannot determine which chat to remind you in.");
        return;
      }
      if (event.source === "dm" && reminder.userId === undefined) {
        await context.actions.reply(event, "Cannot determine which DM to remind you in.");
        return;
      }
      reminders.push(reminder);
      saveReminders(filePath, reminders);
      schedule();
      await context.actions.reply(event, `Reminder set (${id}) for ${formatDuration(duration)} from now.`);
    };

    const cancel = async (event: PluginMessageEvent, args: string): Promise<void> => {
      const idPart = args.trim().toLowerCase();
      if (!idPart) {
        await context.actions.reply(event, "Usage: !remind cancel <id>");
        return;
      }
      const owner = ownerKey(event.sender);
      const matches = reminders.filter(
        (reminder) => reminder.owner === owner && reminder.id.toLowerCase().startsWith(idPart),
      );
      if (matches.length === 0) {
        await context.actions.reply(event, "Reminder not found.");
        return;
      }
      if (matches.length > 1) {
        await context.actions.reply(event, "Multiple reminders match; use a longer id.");
        return;
      }
      const target = matches[0]!;
      reminders = reminders.filter((reminder) => reminder.id !== target.id);
      saveReminders(filePath, reminders);
      schedule();
      await context.actions.reply(event, `Reminder ${target.id} cancelled.`);
    };

    context.command(
      "remind",
      async ({ args }, event) => {
        const trimmed = args.trim();
        const lower = trimmed.toLowerCase();
        if (!trimmed || lower === "help") {
          await context.actions.reply(
            event,
            "Usage: !remind <duration> <text> | !remind list | !remind cancel <id>",
          );
          return;
        }
        if (lower === "list") {
          await listOwn(event);
          return;
        }
        if (lower.startsWith("cancel ") || lower === "cancel") {
          await cancel(event, lower === "cancel" ? "" : trimmed.slice(7));
          return;
        }
        await create(event, trimmed);
      },
      { description: "Create, list, or cancel persistent reminders." },
    );
    context.command(
      "reminders",
      async (_invocation, event) => {
        await listOwn(event);
      },
      { description: "List your upcoming reminders." },
    );

    context.onDispose(() => {
      disposed = true;
      clearTimeout(timer);
      timer = undefined;
    });
    schedule();
  },
};

export default reminderPlugin;
