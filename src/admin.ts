import { createHash } from "node:crypto";
import type { UserInfo } from "@wired/client";
import type { BotConfig } from "./config.ts";
import type { Logger } from "./log.ts";
import {
  allowedEffortChoices,
  effectiveCooldownMs,
  effectiveEffortLevels,
  effectiveModelPreset,
  effectivePrivateChatCooldownMs,
  effectiveReasoningEffort,
  effectiveTargets,
  effectiveWakePrefixes,
  getRuntimeSettings,
  isAdminUser,
  parseAdminCommand,
  saveRuntimeSettings,
  type RuntimeSettings,
} from "./policy.ts";
import type { BotState } from "./state.ts";

export interface AdminActions {
  status(channel: "dm" | "public"): string;
  say(conversation: string, text: string): Promise<string>;
  postNews(text: string): Promise<string>;
  plugins(args: string, actor?: string): Promise<string>;
}

export interface AdminResult {
  handled: boolean;
  reply?: string;
}

function contentHash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
}

function parseArgs(rest: string): { command: string; args: string } {
  const space = rest.search(/\s/);
  if (space === -1) return { command: rest.toLowerCase(), args: "" };
  return { command: rest.slice(0, space).toLowerCase(), args: rest.slice(space + 1).trim() };
}

const TARGET_PATTERN = /^(?:\*|dm|news|[cbt](?:\d+|\*))$/i;
const CONVERSATION_PATTERN = /^(?:c|b|t)\d+$/i;
const MAX_ADMIN_TEXT_BYTES = 8192;
const MUTATION_COMMANDS: Record<string, true> = {
  enable: true,
  disable: true,
  instruction: true,
  persona: true,
  target: true,
  cooldown: true,
  model: true,
  effort: true,
  wake: true,
  say: true,
  news: true,
  plugins: true,
  reset: true,
};

export class AdminController {
  private readonly config: BotConfig;
  private readonly state: BotState;
  private readonly actions: AdminActions;
  private readonly logger: Logger;
  private readonly dryRun: boolean;

  constructor(config: BotConfig, state: BotState, actions: AdminActions, logger: Logger, dryRun = false) {
    this.config = config;
    this.state = state;
    this.actions = actions;
    this.logger = logger;
    this.dryRun = dryRun;
  }

  async handle(text: string, sender: UserInfo | undefined, channel: "dm" | "public"): Promise<AdminResult> {
    const rest = parseAdminCommand(text, this.config.admin.prefix);
    if (rest === undefined) return { handled: false };
    if (!isAdminUser(sender, this.config)) {
      if (channel === "dm") {
        this.logger.debug("ignoring prefixed DM from non-admin", { senderUid: sender?.id ?? null });
        return { handled: true };
      }
      return { handled: false };
    }
    if (!sender) return { handled: true };
    const { command, args } = parseArgs(rest);
    if (channel === "public" && command !== "status") {
      return MUTATION_COMMANDS[command] ? { handled: true } : { handled: false };
    }
    try {
      const reply = await this.execute(command, args, sender, channel);
      return { handled: true, ...(reply !== undefined ? { reply } : {}) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn("admin command failed", { command, actor: sender.login, error: message });
      return { handled: true, reply: `Error: ${message}` };
    }
  }

  private async execute(command: string, args: string, sender: UserInfo, channel: "dm" | "public"): Promise<string | undefined> {
    const runtime = getRuntimeSettings(this.state);
    const actor = sender.login ?? `uid:${sender.id}`;
    switch (command) {
      case "status":
        return this.actions.status(channel);
      case "enable":
      case "disable": {
        const next: RuntimeSettings = { ...runtime, enabled: command === "enable" };
        saveRuntimeSettings(this.state, next, actor);
        this.audit(sender, command, ["enabled"]);
        return `Bot ${next.enabled ? "enabled" : "disabled"}.`;
      }
      case "instruction": {
        return this.setTextField("instruction", args, runtime, sender, actor);
      }
      case "persona": {
        return this.setTextField("persona", args, runtime, sender, actor);
      }
      case "target": {
        return this.handleTarget(args, runtime, sender, actor);
      }
      case "cooldown": {
        const parts = args.trim().split(/\s+/).filter(Boolean);
        if (parts.length > 2) {
          return "Usage: cooldown [chat|private] <seconds 0-86400|default>";
        }
        const first = (parts[0] ?? "").toLowerCase();
        if (first === "dm") return "DMs do not use a cooldown.";
        const scope = parts.length > 1 ? (parts[0]?.toLowerCase() ?? "chat") : "chat";
        const secondsText = parts.length > 1 ? (parts[1] ?? "") : (parts[0] ?? "");
        if (scope !== "chat" && scope !== "private") {
          return "Usage: cooldown [chat|private] <seconds 0-86400|default>";
        }
        const isPrivate = scope === "private";
        const label = isPrivate ? "Private chat cooldown" : "Cooldown";
        if (secondsText.toLowerCase() === "default") {
          const next: RuntimeSettings = { ...runtime };
          if (isPrivate) delete next.privateChatCooldownMs;
          else delete next.cooldownMs;
          saveRuntimeSettings(this.state, next, actor);
          this.audit(sender, "cooldown", [isPrivate ? "privateChatCooldownMs" : "cooldownMs"], args);
          return `${label} reset to default.`;
        }
        const seconds = Number(secondsText);
        if (!secondsText || !Number.isFinite(seconds) || seconds < 0 || seconds > 86_400) {
          return "Usage: cooldown [chat|private] <seconds 0-86400|default>";
        }
        const wholeSeconds = Math.trunc(seconds);
        const ms = wholeSeconds * 1000;
        const next: RuntimeSettings = isPrivate
          ? { ...runtime, privateChatCooldownMs: ms }
          : { ...runtime, cooldownMs: ms };
        saveRuntimeSettings(this.state, next, actor);
        this.audit(sender, "cooldown", [isPrivate ? "privateChatCooldownMs" : "cooldownMs"], args);
        return `${label} set to ${wholeSeconds}s.`;
      }
      case "effort": {
        const rawLevel = args.trim().toLowerCase();
        const choices = allowedEffortChoices(this.config, runtime);
        const presetName = effectiveModelPreset(this.config, runtime);
        if (!rawLevel) return `Usage: effort <${choices.join("|")}> | effort default`;
        if (rawLevel === "default" || rawLevel === "reset") {
          const next: RuntimeSettings = { ...runtime };
          delete next.reasoningEffort;
          saveRuntimeSettings(this.state, next, actor);
          this.audit(sender, "effort", ["reasoningEffort"]);
          return `Reasoning effort reset to default (${effectiveReasoningEffort(this.config, next)}).`;
        }
        const level = ["off", "none", "disabled", "disable", "false", "0"].includes(rawLevel) ? "disabled" : rawLevel;
        if (!choices.includes(level)) {
          return `Unsupported effort level "${args.trim()}" for ${presetName}. Allowed: ${choices.join(", ")}`;
        }
        const next: RuntimeSettings = { ...runtime, reasoningEffort: level };
        saveRuntimeSettings(this.state, next, actor);
        this.audit(sender, "effort", ["reasoningEffort"]);
        const preset = this.config.llm.presets.get(presetName);
        if (level === "disabled" && preset?.disableMode === "lowest") {
          return `Reasoning effort set to disabled; ${preset.model} cannot disable reasoning, using lowest effort (${preset.effortLevels[0] ?? "low"}).`;
        }
        return `Reasoning effort set to ${level}.`;
      }
      case "model": {
        const name = args.trim().toLowerCase();
        if (!name) return "Usage: model <preset>";
        if (name === "default" || name === "reset") {
          const next: RuntimeSettings = { ...runtime };
          delete next.modelPreset;
          const defaultPreset = this.config.llm.presets.get(this.config.llm.defaultPreset);
          if (
            next.reasoningEffort &&
            next.reasoningEffort !== "disabled" &&
            defaultPreset &&
            !defaultPreset.effortLevels.includes(next.reasoningEffort)
          ) {
            delete next.reasoningEffort;
          }
          saveRuntimeSettings(this.state, next, actor);
          this.audit(sender, "model", ["modelPreset"]);
          return `Model preset reset to default (${this.config.llm.defaultPreset}). Reasoning effort: ${effectiveReasoningEffort(this.config, next)}.`;
        }
        if (!this.config.llm.presets.has(name)) {
          return `Unknown model preset. Available: ${[...this.config.llm.presets.keys()].join(", ")}`;
        }
        const preset = this.config.llm.presets.get(name);
        if (!preset) return `Unknown model preset. Available: ${[...this.config.llm.presets.keys()].join(", ")}`;
        const next: RuntimeSettings = { ...runtime, modelPreset: name };
        let effortNote = "";
        if (
          next.reasoningEffort &&
          next.reasoningEffort !== "disabled" &&
          !preset.effortLevels.includes(next.reasoningEffort)
        ) {
          effortNote = ` Reasoning effort reset from ${next.reasoningEffort} to ${effectiveReasoningEffort(this.config, { ...next, reasoningEffort: undefined })}.`;
          delete next.reasoningEffort;
        } else {
          effortNote = ` Reasoning effort: ${effectiveReasoningEffort(this.config, next)}.`;
        }
        saveRuntimeSettings(this.state, next, actor);
        this.audit(sender, "model", ["modelPreset"]);
        return `Model preset set to ${name}.${effortNote}`;
      }
      case "wake": {
        const lower = args.trim().toLowerCase();
        if (lower === "clear" || lower === "reset") {
          const next: RuntimeSettings = { ...runtime };
          delete next.wakePrefixes;
          saveRuntimeSettings(this.state, next, actor);
          this.audit(sender, "wake", ["wakePrefixes"]);
          return "Wake prefixes reset to deployment config.";
        }
        if (!lower.startsWith("set ")) return "Usage: wake set <comma-separated prefixes> | wake clear";
        const prefixes = args
          .slice(4)
          .split(",")
          .map((item) => item.trim())
          .filter((item) => item.length > 0);
        if (prefixes.length === 0 || prefixes.some((prefix) => prefix.length > 32 || /\s/.test(prefix))) {
          return "Wake prefixes must be non-empty tokens without whitespace";
        }
        const next: RuntimeSettings = { ...runtime, wakePrefixes: prefixes };
        saveRuntimeSettings(this.state, next, actor);
        this.audit(sender, "wake", ["wakePrefixes"], prefixes.join(","));
        return `Wake prefixes set (${prefixes.length}).`;
      }
      case "say": {
        const space = args.indexOf(" ");
        if (space <= 0) return "Usage: say <conversation such as c1 or t12> <text>";
        const conversation = args.slice(0, space).toLowerCase();
        const message = args.slice(space + 1).trim();
        if (!CONVERSATION_PATTERN.test(conversation) || !message) {
          return "Usage: say <cN|bN|tN> <text>";
        }
        if (!this.dryRun && !this.config.allowWrite) return "Wired writes are disabled.";
        const result = await this.actions.say(conversation, message);
        this.audit(sender, "say", [conversation], message);
        return result;
      }
      case "news": {
        const message = args.trim();
        if (!message) return "Usage: news <text>";
        if (!this.dryRun && (!this.config.allowWrite || !this.config.allowNews)) {
          return "News posting is disabled (requires WIRED_ALLOW_WRITE=1 and BOT_ALLOW_NEWS=1).";
        }
        const result = await this.actions.postNews(message);
        this.audit(sender, "news", ["news"], message);
        return result;
      }
      case "plugins": {
        const sub = args.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
        const reply = await this.actions.plugins(args, actor);
        if (["enable", "disable", "reset", "clear"].includes(sub)) {
          this.audit(sender, "plugins", ["plugins"]);
        }
        return reply;
      }
      case "reset": {
        this.state.deleteSetting("runtime");
        this.audit(sender, "reset", ["runtime"]);
        return "Runtime settings reset to deployment defaults.";
      }
      default:
        if (channel === "public") return undefined;
        return "Unknown command. Use: status, enable, disable, instruction, persona, target, cooldown, model, effort, wake, say, news, plugins, reset.";
    }
  }

  private setTextField(
    field: "instruction" | "persona",
    args: string,
    runtime: RuntimeSettings,
    sender: UserInfo,
    actor: string,
  ): string {
    const lower = args.trim().toLowerCase();
    const next: RuntimeSettings = { ...runtime };
    if (lower === "clear" || lower === "reset") {
      delete next[field];
      saveRuntimeSettings(this.state, next, actor);
      this.audit(sender, `${field}.clear`, [field]);
      return `${field} cleared.`;
    }
    if (lower.startsWith("set ")) {
      const value = args.slice(4).trim();
      if (!value) return `Usage: ${field} set <text> | ${field} clear`;
      if (Buffer.byteLength(value, "utf8") > MAX_ADMIN_TEXT_BYTES) {
        return `${field} exceeds ${MAX_ADMIN_TEXT_BYTES} bytes`;
      }
      next[field] = value;
      saveRuntimeSettings(this.state, next, actor);
      this.audit(sender, `${field}.set`, [field], value);
      return `${field} updated (${Buffer.byteLength(value, "utf8")} bytes).`;
    }
    return `Usage: ${field} set <text> | ${field} clear`;
  }

  private handleTarget(args: string, runtime: RuntimeSettings, sender: UserInfo, actor: string): string {
    const space = args.search(/\s/);
    const action = (space === -1 ? args : args.slice(0, space)).trim().toLowerCase();
    const value = space === -1 ? "" : args.slice(space + 1).trim().toLowerCase();
    const current = effectiveTargets(this.config, runtime);
    if (action === "clear" || action === "reset") {
      const next: RuntimeSettings = { ...runtime };
      delete next.targets;
      saveRuntimeSettings(this.state, next, actor);
      this.audit(sender, "target.clear", ["targets"]);
      return "Targets reset to deployment config.";
    }
    if (action !== "add" && action !== "remove") {
      return "Usage: target add <pattern> | target remove <pattern> | target clear";
    }
    if (!TARGET_PATTERN.test(value)) {
      return "Invalid target pattern (use c1, c*, b12, t*, dm, news, or *)";
    }
    if (action === "add") {
      const base = current.length === 0 ? [] : current;
      if (base.includes(value)) return `Target already present.`;
      const nextList = [...base, value];
      const next: RuntimeSettings = { ...runtime, targets: nextList };
      saveRuntimeSettings(this.state, next, actor);
      this.audit(sender, "target.add", ["targets"]);
      return `Target added. Active patterns: ${nextList.join(", ")}`;
    }
    if (current.length === 0) {
      return "All targets are currently allowed; add explicit targets before removing one.";
    }
    if (!current.includes(value)) return "Target not present.";
    const nextList = current.filter((item) => item !== value);
    const next: RuntimeSettings = { ...runtime, targets: nextList };
    saveRuntimeSettings(this.state, next, actor);
    this.audit(sender, "target.remove", ["targets"]);
    return nextList.length > 0 ? `Target removed. Active patterns: ${nextList.join(", ")}` : "No explicit targets remain; all targets allowed.";
  }

  private audit(sender: UserInfo, command: string, changedFields: string[], content?: string): void {
    this.state.audit({
      actorUid: sender.id,
      ...(sender.login !== undefined ? { actorLogin: sender.login } : {}),
      command,
      changedFields,
      ...(content !== undefined ? { contentLength: Buffer.byteLength(content, "utf8"), contentHash: contentHash(content) } : {}),
    });
  }
}

export function adminStatusSummary(
  config: BotConfig,
  state: BotState,
  runtime: RuntimeSettings,
  extra: Record<string, unknown> = {},
): string {
  const summary = {
    nick: config.wired.nick,
    status: config.wired.status,
    enabled: runtime.enabled,
    modelPreset: effectiveModelPreset(config, runtime),
    reasoningEffort: effectiveReasoningEffort(config, runtime),
    effortLevels: allowedEffortChoices(config, runtime),
    targets: effectiveTargets(config, runtime),
    cooldownMs: effectiveCooldownMs(config, runtime),
    privateChatCooldownMs: effectivePrivateChatCooldownMs(config, runtime),
    wakePrefixes: effectiveWakePrefixes(config, runtime),
    instructionSet: runtime.instruction !== undefined,
    personaSet: runtime.persona !== undefined,
    ...extra,
  };
  return JSON.stringify(summary);
}
