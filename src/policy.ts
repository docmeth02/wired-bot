import type { UserInfo } from "@wired/client";
import type { BotConfig } from "./config.ts";
import { isTargetMatched } from "./config.ts";
import type { BotState } from "./state.ts";

export interface RuntimeSettings {
  enabled: boolean;
  instruction?: string;
  persona?: string;
  targets?: string[];
  cooldownMs?: number;
  privateChatCooldownMs?: number;
  modelPreset?: string;
  reasoningEffort?: string;
  wakePrefixes?: string[];
  /** Effective plugin list override; unset means use BOT_PLUGINS from config. */
  plugins?: string[];
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function getRuntimeSettings(state: BotState): RuntimeSettings {
  const raw: unknown = state.getSetting("runtime");
  const result: RuntimeSettings = { enabled: true };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return result;
  if ("enabled" in raw && typeof raw.enabled === "boolean") result.enabled = raw.enabled;
  if ("instruction" in raw && typeof raw.instruction === "string" && raw.instruction.length > 0) {
    result.instruction = raw.instruction;
  }
  if ("persona" in raw && typeof raw.persona === "string" && raw.persona.length > 0) {
    result.persona = raw.persona;
  }
  if ("targets" in raw && isStringArray(raw.targets)) result.targets = raw.targets;
  if ("cooldownMs" in raw && typeof raw.cooldownMs === "number" && Number.isFinite(raw.cooldownMs) && raw.cooldownMs >= 0) {
    result.cooldownMs = Math.trunc(raw.cooldownMs);
  }
  if (
    "privateChatCooldownMs" in raw &&
    typeof raw.privateChatCooldownMs === "number" &&
    Number.isFinite(raw.privateChatCooldownMs) &&
    raw.privateChatCooldownMs >= 0
  ) {
    result.privateChatCooldownMs = Math.trunc(raw.privateChatCooldownMs);
  }
  if ("modelPreset" in raw && typeof raw.modelPreset === "string" && raw.modelPreset.length > 0) {
    result.modelPreset = raw.modelPreset;
  }
  if ("reasoningEffort" in raw && typeof raw.reasoningEffort === "string" && raw.reasoningEffort.length > 0) {
    result.reasoningEffort = raw.reasoningEffort;
  }
  if ("wakePrefixes" in raw && isStringArray(raw.wakePrefixes)) result.wakePrefixes = raw.wakePrefixes;
  if ("plugins" in raw && isStringArray(raw.plugins)) {
    result.plugins = [...new Set(raw.plugins.map((name) => name.trim().toLowerCase()).filter((name) => name.length > 0))];
  }
  return result;
}

export function saveRuntimeSettings(state: BotState, settings: RuntimeSettings, updatedBy: string): void {
  const cleaned: RuntimeSettings = { enabled: settings.enabled };
  if (settings.instruction !== undefined) cleaned.instruction = settings.instruction;
  if (settings.persona !== undefined) cleaned.persona = settings.persona;
  if (settings.targets !== undefined) cleaned.targets = settings.targets;
  if (settings.cooldownMs !== undefined) cleaned.cooldownMs = settings.cooldownMs;
  if (settings.privateChatCooldownMs !== undefined) cleaned.privateChatCooldownMs = settings.privateChatCooldownMs;
  if (settings.modelPreset !== undefined) cleaned.modelPreset = settings.modelPreset;
  if (settings.reasoningEffort !== undefined) cleaned.reasoningEffort = settings.reasoningEffort;
  if (settings.wakePrefixes !== undefined) cleaned.wakePrefixes = settings.wakePrefixes;
  if (settings.plugins !== undefined) cleaned.plugins = [...new Set(settings.plugins.map((name) => name.trim().toLowerCase()).filter((name) => name.length > 0))];
  state.setSetting("runtime", cleaned, updatedBy);
}

export function effectiveTargets(config: BotConfig, runtime: RuntimeSettings): string[] {
  return runtime.targets ?? config.targets;
}

export function effectiveCooldownMs(config: BotConfig, runtime: RuntimeSettings): number {
  return runtime.cooldownMs ?? config.queue.perUserCooldownMs;
}

export function effectivePrivateChatCooldownMs(config: BotConfig, runtime: RuntimeSettings): number {
  return runtime.privateChatCooldownMs ?? config.queue.privateChatCooldownMs;
}

export function effectiveCooldownForConversation(
  config: BotConfig,
  runtime: RuntimeSettings,
  conversation: string,
): number {
  if (conversation.startsWith("dm:")) return 0;
  const chat = /^c(\d+)$/.exec(conversation);
  if (!chat) return effectiveCooldownMs(config, runtime);
  const chatId = Number(chat[1]);
  return Number.isSafeInteger(chatId) && chatId === 1
    ? effectiveCooldownMs(config, runtime)
    : effectivePrivateChatCooldownMs(config, runtime);
}

export function effectiveWakePrefixes(config: BotConfig, runtime: RuntimeSettings): string[] {
  return runtime.wakePrefixes ?? config.wake.prefixes;
}

export function effectivePlugins(config: BotConfig, runtime: RuntimeSettings): string[] {
  return runtime.plugins ?? config.plugins.enabled;
}

export function effectiveModelPreset(config: BotConfig, runtime: RuntimeSettings): string {
  return runtime.modelPreset && config.llm.presets.has(runtime.modelPreset)
    ? runtime.modelPreset
    : config.llm.defaultPreset;
}

export function effectiveEffortLevels(config: BotConfig, runtime: RuntimeSettings): string[] {
  const preset = config.llm.presets.get(effectiveModelPreset(config, runtime));
  return preset?.effortLevels ?? config.llm.effortLevels;
}

export function allowedEffortChoices(config: BotConfig, runtime: RuntimeSettings): string[] {
  return [...effectiveEffortLevels(config, runtime), "disabled"];
}

export function effectiveReasoningEffort(config: BotConfig, runtime: RuntimeSettings): string {
  const levels = effectiveEffortLevels(config, runtime);
  const runtimeEffort = runtime.reasoningEffort;
  if (runtimeEffort === "disabled" || (runtimeEffort !== undefined && levels.includes(runtimeEffort))) {
    return runtimeEffort;
  }
  if (config.llm.reasoningEffort === "disabled") return "disabled";
  if (levels.includes(config.llm.reasoningEffort)) return config.llm.reasoningEffort;
  return levels[0] ?? config.llm.reasoningEffort;
}

export function conversationAllowed(config: BotConfig, runtime: RuntimeSettings, conversation: string): boolean {
  return isTargetMatched(effectiveTargets(config, runtime), conversation);
}

export function isAdminUser(user: UserInfo | undefined, config: BotConfig): boolean {
  if (!user || user.admin !== true || !user.login) return false;
  return config.admin.allowlist.has(user.login.toLowerCase());
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function extractMention(
  text: string,
  nick: string,
  wakePrefixes: string[],
): { mentioned: boolean; cleaned: string } {
  // Generic nicknames like "Bot" collide with ordinary chat text, so nick
  // mentions require an explicit @. Bare wake prefixes remain configurable via
  // BOT_WAKE_PREFIXES when a deployment deliberately wants one.
  const tokens = [
    ...(nick.length > 0 ? [`@${escapeRegExp(nick)}`] : []),
    ...wakePrefixes.filter((prefix) => prefix.length > 0).map(escapeRegExp),
  ];
  tokens.sort((a, b) => b.length - a.length);
  if (tokens.length === 0) return { mentioned: false, cleaned: text.trim() };
  const pattern = new RegExp(`(^|[^\\p{L}\\p{N}_])(${tokens.join("|")})(?=$|[^\\p{L}\\p{N}_@])`, "giu");
  let mentioned = false;
  const replaced = text.replace(pattern, (_match, boundary: string) => {
    mentioned = true;
    return boundary;
  });
  const cleaned = replaced
    .replace(/^[\s,:;\-]+/u, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return { mentioned, cleaned };
}

export function parseAdminCommand(text: string, prefix: string): string | undefined {
  if (!prefix) return undefined;
  if (!text.toLowerCase().startsWith(prefix.toLowerCase())) return undefined;
  const rest = text.slice(prefix.length);
  if (rest.length > 0 && !/^\s/.test(rest)) return undefined;
  return rest.trim();
}

export function resolveNewsAdminAuthor(
  authorNick: string,
  users: Iterable<UserInfo>,
  config: BotConfig,
  excludeUid?: number,
): UserInfo | undefined {
  const matches: UserInfo[] = [];
  for (const user of users) {
    if (excludeUid !== undefined && user.id === excludeUid) continue;
    if (user.nick === authorNick) matches.push(user);
  }
  if (matches.length !== 1) return undefined;
  return isAdminUser(matches[0], config) ? matches[0] : undefined;
}

export function conversationForChat(chatId: number): string {
  return `c${chatId}`;
}

export function conversationForDm(userId: number): string {
  return `dm:${userId}`;
}

export const NEWS_CONVERSATION = "news";
