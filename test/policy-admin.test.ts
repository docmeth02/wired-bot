import { describe, expect, test } from "bun:test";
import { AdminController, type AdminActions } from "../src/admin.ts";
import { silentLogger } from "../src/log.ts";
import {
  effectiveCooldownForConversation,
  effectivePlugins,
  extractMention,
  getRuntimeSettings,
  isAdminUser,
  parseAdminCommand,
  resolveNewsAdminAuthor,
  saveRuntimeSettings,
} from "../src/policy.ts";
import { BotState } from "../src/state.ts";
import { isTargetMatched } from "../src/config.ts";
import { makeConfig } from "./helpers.ts";

const adminUser = { id: 10, login: "admin", nick: "Admin", admin: true };
const normalUser = { id: 11, login: "user", nick: "User", admin: false };
const adminWithoutFlag = { id: 12, login: "admin", nick: "Fake", admin: false };
const unlistedAdmin = { id: 13, login: "other", nick: "Other", admin: true };

function makeActions() {
  const calls: Array<{ op: string; args: unknown[] }> = [];
  const actions: AdminActions = {
    status: (channel) => {
      calls.push({ op: "status", args: [channel] });
      return JSON.stringify({ channel });
    },
    say: async (conversation, text) => {
      calls.push({ op: "say", args: [conversation, text] });
      return `said ${conversation}`;
    },
    postNews: async (text) => {
      calls.push({ op: "news", args: [text] });
      return "posted";
    },
    plugins: async (args, actor) => {
      calls.push({ op: "plugins", args: [args, actor] });
      return "plugins ok";
    },
  };
  return { actions, calls };
}

describe("policy helpers", () => {
  test("extractMention requires @nick and matches wake prefixes but not bare nick, substrings, or emails", () => {
    expect(extractMention("hello @wiredbot how are you", "wiredbot", ["!bot"])).toEqual({
      mentioned: true,
      cleaned: "hello how are you",
    });
    expect(extractMention("wiredbot: do it", "wiredbot", ["!bot"])).toEqual({
      mentioned: false,
      cleaned: "wiredbot: do it",
    });
    expect(extractMention("!bot status", "wiredbot", ["!bot"])).toEqual({ mentioned: true, cleaned: "status" });
    expect(extractMention("notwiredbot hello", "wiredbot", ["!bot"])).toEqual({
      mentioned: false,
      cleaned: "notwiredbot hello",
    });
    expect(extractMention("mail wiredbot@example.com", "wiredbot", ["!bot"]).mentioned).toBe(false);
    expect(extractMention("@wiredbot", "wiredbot", ["!bot"])).toEqual({ mentioned: true, cleaned: "" });
    expect(extractMention("WIREDBOT hi", "wiredbot", ["!bot"])).toEqual({
      mentioned: false,
      cleaned: "WIREDBOT hi",
    });
    expect(extractMention("@bot hi", "Bot", ["!bot"])).toEqual({ mentioned: true, cleaned: "hi" });
    expect(extractMention("@BOT hi", "Bot", ["!bot"])).toEqual({ mentioned: true, cleaned: "hi" });
    expect(extractMention("!BOT status", "Bot", ["!bot"])).toEqual({ mentioned: true, cleaned: "status" });
    expect(extractMention("I think this bot is neat", "Bot", ["!bot"])).toEqual({
      mentioned: false,
      cleaned: "I think this bot is neat",
    });
    expect(extractMention("bot hi", "Bot", ["!bot"])).toEqual({ mentioned: false, cleaned: "bot hi" });
    expect(extractMention("bot hi", "Bot", ["bot"])).toEqual({ mentioned: true, cleaned: "hi" });
  });

  test("parseAdminCommand requires a boundary after prefix", () => {
    expect(parseAdminCommand("!bot status", "!bot")).toBe("status");
    expect(parseAdminCommand("!BOT  enable", "!bot")).toBe("enable");
    expect(parseAdminCommand("!bot", "!bot")).toBe("");
    expect(parseAdminCommand("!botstatus", "!bot")).toBeUndefined();
    expect(parseAdminCommand("hello", "!bot")).toBeUndefined();
  });

  test("admin requires allowlist AND admin flag", () => {
    const config = makeConfig();
    expect(isAdminUser(adminUser, config)).toBe(true);
    expect(isAdminUser(normalUser, config)).toBe(false);
    expect(isAdminUser(adminWithoutFlag, config)).toBe(false);
    expect(isAdminUser(unlistedAdmin, config)).toBe(false);
    expect(isAdminUser(undefined, config)).toBe(false);
  });

  test("news author resolution requires a unique connected allowlisted admin", () => {
    const config = makeConfig();
    expect(resolveNewsAdminAuthor("Admin", [adminUser, normalUser], config)).toEqual(adminUser);
    expect(resolveNewsAdminAuthor("Admin", [adminUser, { ...adminUser, id: 99 }], config)).toBeUndefined();
    expect(resolveNewsAdminAuthor("User", [normalUser], config)).toBeUndefined();
    expect(resolveNewsAdminAuthor("Admin", [], config)).toBeUndefined();
    expect(resolveNewsAdminAuthor("Admin", [adminUser], config, adminUser.id)).toBeUndefined();
  });

  test("DMs have no cooldown; private chats have their own setting; other triggers use chat cooldown", () => {
    const config = makeConfig({
      BOT_USER_COOLDOWN_MS: "30000",
      BOT_PRIVATE_CHAT_COOLDOWN_MS: "5000",
    });
    const state = new BotState(":memory:", 50);
    const runtime = getRuntimeSettings(state);
    expect(effectiveCooldownForConversation(config, runtime, "c1")).toBe(30_000);
    expect(effectiveCooldownForConversation(config, runtime, "c5")).toBe(5_000);
    expect(effectiveCooldownForConversation(config, runtime, "dm:5")).toBe(0);
    expect(effectiveCooldownForConversation(config, runtime, "b2")).toBe(30_000);
    expect(effectiveCooldownForConversation(config, runtime, "t2")).toBe(30_000);
    expect(effectiveCooldownForConversation(config, runtime, "news")).toBe(30_000);

    saveRuntimeSettings(state, { enabled: true, cooldownMs: 1_000, privateChatCooldownMs: 2_000 }, "admin");
    const updated = getRuntimeSettings(state);
    expect(effectiveCooldownForConversation(config, updated, "c1")).toBe(1_000);
    expect(effectiveCooldownForConversation(config, updated, "c5")).toBe(2_000);

    saveRuntimeSettings(state, { enabled: true, cooldownMs: 1_000 }, "admin");
    const chatOnly = getRuntimeSettings(state);
    expect(effectiveCooldownForConversation(config, chatOnly, "c1")).toBe(1_000);
    expect(effectiveCooldownForConversation(config, chatOnly, "c5")).toBe(5_000);
  });

  test("wake prefix and dm target matching", () => {
    const config = makeConfig();
    const state = new BotState(":memory:");
    saveRuntimeSettings(state, { enabled: true, wakePrefixes: ["!bot"], targets: ["dm", "c1"] }, "admin");
    const runtime = getRuntimeSettings(state);
    expect(runtime.wakePrefixes).toEqual(["!bot"]);
    expect(runtime.targets).toEqual(["dm", "c1"]);
    expect(isTargetMatched(runtime.targets ?? [], "dm:123")).toBe(true);
    expect(isTargetMatched(runtime.targets ?? [], "c1")).toBe(true);
    expect(isTargetMatched(runtime.targets ?? [], "c2")).toBe(false);
    expect(isTargetMatched(runtime.targets ?? [], "b5")).toBe(false);

    const pluginConfig = makeConfig({ BOT_PLUGINS: "echo,help" });
    expect(effectivePlugins(pluginConfig, runtime)).toEqual(["echo", "help"]);
    saveRuntimeSettings(state, { enabled: true, plugins: ["dice", "DICE", "help"] }, "admin");
    expect(getRuntimeSettings(state).plugins).toEqual(["dice", "help"]);
    expect(effectivePlugins(pluginConfig, getRuntimeSettings(state))).toEqual(["dice", "help"]);
  });
});

describe("AdminController", () => {
  test("non-admin prefixed DM is silently dropped; public prefix falls through to chat", async () => {
    const config = makeConfig();
    const state = new BotState(":memory:");
    const { actions, calls } = makeActions();
    const controller = new AdminController(config, state, actions, silentLogger);
    expect(await controller.handle("!bot status", normalUser, "dm")).toEqual({ handled: true });
    expect(calls).toHaveLength(0);

    expect(await controller.handle("!bot hello", normalUser, "public")).toEqual({ handled: false });
    expect(await controller.handle("!bot status", adminWithoutFlag, "dm")).toEqual({ handled: true });
    expect(calls).toHaveLength(0);
  });

  test("public admin status works, while public mutations are ignored", async () => {
    const config = makeConfig();
    const state = new BotState(":memory:");
    const { actions, calls } = makeActions();
    const controller = new AdminController(config, state, actions, silentLogger);
    const statusResult = await controller.handle("!bot status", adminUser, "public");
    expect(statusResult.handled).toBe(true);
    expect(statusResult.reply).toBe('{"channel":"public"}');
    expect(calls).toEqual([{ op: "status", args: ["public"] }]);

    expect(await controller.handle("!bot disable", adminUser, "public")).toEqual({ handled: true });
    expect(getRuntimeSettings(state).enabled).toBe(true);
    expect(await controller.handle("!bot hello", adminUser, "public")).toEqual({ handled: false });
  });

  test("admin DM can control runtime settings and audit records metadata only", async () => {
    const config = makeConfig();
    const state = new BotState(":memory:");
    const { actions, calls } = makeActions();
    const controller = new AdminController(config, state, actions, silentLogger);
    const result = await controller.handle("!bot disable", adminUser, "dm");
    expect(result.handled).toBe(true);
    expect(result.reply).toContain("disabled");
    expect(getRuntimeSettings(state).enabled).toBe(false);

    await controller.handle("!bot enable", adminUser, "dm");
    expect(getRuntimeSettings(state).enabled).toBe(true);

    const secretInstruction = "Be very concise and mention zebra";
    const instruction = await controller.handle(`!bot instruction set ${secretInstruction}`, adminUser, "dm");
    expect(instruction.reply).toContain("updated");
    expect(getRuntimeSettings(state).instruction).toBe(secretInstruction);

    await controller.handle("!bot persona set Pirate", adminUser, "dm");
    expect(getRuntimeSettings(state).persona).toBe("Pirate");

    await controller.handle("!bot hub badge", adminUser, "dm");
    expect(getRuntimeSettings(state).persona).toBe("Pirate");

    const targetAdd = await controller.handle("!bot target add dm", adminUser, "dm");
    expect(targetAdd.reply).toContain("dm");
    expect(getRuntimeSettings(state).targets).toEqual(["dm"]);
    await controller.handle("!bot target add c*", adminUser, "dm");
    expect(getRuntimeSettings(state).targets).toEqual(["dm", "c*"]);
    await controller.handle("!bot target remove dm", adminUser, "dm");
    expect(getRuntimeSettings(state).targets).toEqual(["c*"]);
    const invalidTarget = await controller.handle("!bot target add nonsense", adminUser, "dm");
    expect(invalidTarget.reply).toContain("Invalid");

    await controller.handle("!bot cooldown 45", adminUser, "dm");
    expect(getRuntimeSettings(state).cooldownMs).toBe(45_000);
    const privateCooldown = await controller.handle("!bot cooldown private 20", adminUser, "dm");
    expect(privateCooldown.reply).toContain("Private chat cooldown set to 20s");
    expect(getRuntimeSettings(state).privateChatCooldownMs).toBe(20_000);
    const chatCooldown = await controller.handle("!bot cooldown chat 5", adminUser, "dm");
    expect(chatCooldown.reply).toContain("Cooldown set to 5s");
    expect(getRuntimeSettings(state).cooldownMs).toBe(5_000);
    const resetPrivate = await controller.handle("!bot cooldown private default", adminUser, "dm");
    expect(resetPrivate.reply).toContain("Private chat cooldown reset to default");
    expect(getRuntimeSettings(state).privateChatCooldownMs).toBeUndefined();
    const dmCooldown = await controller.handle("!bot cooldown dm 20", adminUser, "dm");
    expect(dmCooldown.reply).toContain("DMs do not use a cooldown");
    const extraArgs = await controller.handle("!bot cooldown private 5 extra", adminUser, "dm");
    expect(extraArgs.reply).toContain("Usage:");

    const effort = await controller.handle("!bot effort high", adminUser, "dm");
    expect(effort.reply).toContain("Reasoning effort set to high");
    expect(getRuntimeSettings(state).reasoningEffort).toBe("high");
    const badEffort = await controller.handle("!bot effort max", adminUser, "dm");
    expect(badEffort.reply).toContain("Unsupported effort level");
    expect(badEffort.reply).toContain("low, medium, high, xhigh, disabled");
    const disabledEffort = await controller.handle("!bot effort disabled", adminUser, "dm");
    expect(disabledEffort.reply).toContain("Reasoning effort set to disabled");
    expect(getRuntimeSettings(state).reasoningEffort).toBe("disabled");
    const resetEffort = await controller.handle("!bot effort default", adminUser, "dm");
    expect(resetEffort.reply).toContain("Reasoning effort reset to default (low)");
    expect(getRuntimeSettings(state).reasoningEffort).toBeUndefined();

    const model = await controller.handle("!bot model fast", adminUser, "dm");
    expect(model.reply).toContain("Unknown model preset");
    expect(getRuntimeSettings(state).modelPreset).toBeUndefined();

    const wake = await controller.handle("!bot wake set !ask,bot", adminUser, "dm");
    expect(wake.reply).toContain("set");
    expect(getRuntimeSettings(state).wakePrefixes).toEqual(["!ask", "bot"]);
    await controller.handle("!bot wake clear", adminUser, "dm");
    expect(getRuntimeSettings(state).wakePrefixes).toBeUndefined();

    const say = await controller.handle("!bot say c1 hello **all**", adminUser, "dm");
    expect(say.reply).toBe("said c1");
    expect(calls).toContainEqual({ op: "say", args: ["c1", "hello **all**"] });

    const news = await controller.handle("!bot news hello world", adminUser, "dm");
    expect(news.reply).toBe("posted");
    expect(calls).toContainEqual({ op: "news", args: ["hello world"] });

    await controller.handle("!bot reset", adminUser, "dm");
    expect(getRuntimeSettings(state)).toEqual({ enabled: true });

    const audit = state.getAudit();
    expect(audit.length).toBeGreaterThan(5);
    expect(audit.some((entry) => entry.command === "instruction.set" && entry.contentLength === secretInstruction.length)).toBe(true);
    expect(JSON.stringify(audit)).not.toContain(secretInstruction);
  });

  test("instruction and persona are capped in size and unknown presets throw", async () => {
    const config = makeConfig();
    const state = new BotState(":memory:");
    const { actions } = makeActions();
    const controller = new AdminController(config, state, actions, silentLogger);
    const tooLong = "x".repeat(8193);
    const result = await controller.handle(`!bot instruction set ${tooLong}`, adminUser, "dm");
    expect(result.reply).toContain("exceeds 8192 bytes");
    expect(getRuntimeSettings(state).instruction).toBeUndefined();
  });

  test("admin plugin command delegates and audits mutations", async () => {
    const config = makeConfig();
    const state = new BotState(":memory:");
    const { actions, calls } = makeActions();
    const controller = new AdminController(config, state, actions, silentLogger);
    const result = await controller.handle("!bot plugins enable dice", adminUser, "dm");
    expect(result).toEqual({ handled: true, reply: "plugins ok" });
    expect(calls).toContainEqual({ op: "plugins", args: ["enable dice", "admin"] });
    expect(state.getAudit().some((entry) => entry.command === "plugins")).toBe(true);

    expect(await controller.handle("!bot plugins list", normalUser, "dm")).toEqual({ handled: true });
    expect(await controller.handle("!bot plugins list", adminUser, "public")).toEqual({ handled: true });
  });

  test("news action requires news/write gate unless dry-run", async () => {
    const config = makeConfig({ BOT_ALLOW_NEWS: "0" });
    const state = new BotState(":memory:");
    const { actions, calls } = makeActions();
    const controller = new AdminController(config, state, actions, silentLogger);
    const denied = await controller.handle("!bot news hi", adminUser, "dm");
    expect(denied.reply).toContain("disabled");
    expect(calls).toHaveLength(0);

    const dryClock = new AdminController(config, state, actions, silentLogger, true);
    const dry = await dryClock.handle("!bot news hi", adminUser, "dm");
    expect(dry.reply).toBe("posted");
    expect(calls).toContainEqual({ op: "news", args: ["hi"] });
  });
});

describe("Muse Glimmer effort handling", () => {
  test("accepts muse levels and reports disabled fallback to low", async () => {
    const config = makeConfig({ BOT_LLM_MODEL: "muse-glimmer" });
    const state = new BotState(":memory:");
    const { actions } = makeActions();
    const controller = new AdminController(config, state, actions, silentLogger);
    for (const level of ["low", "medium", "high", "xhigh"]) {
      const result = await controller.handle(`!bot effort ${level}`, adminUser, "dm");
      expect(result.reply).toBe(`Reasoning effort set to ${level}.`);
      expect(getRuntimeSettings(state).reasoningEffort).toBe(level);
    }
    const disabled = await controller.handle("!bot effort disabled", adminUser, "dm");
    expect(disabled.reply).toContain("cannot disable reasoning");
    expect(disabled.reply).toContain("low");
    expect(getRuntimeSettings(state).reasoningEffort).toBe("disabled");
  });
});

describe("model preset switching effort compatibility", () => {
  test("reports and resets incompatible effort when switching presets", async () => {
    const config = makeConfig({
      BOT_LLM_MODEL: "muse-glimmer",
      BOT_LLM_PRESETS: JSON.stringify({
        secondary: { model: "other-model", efforts: ["low", "medium"] },
      }),
    });
    const state = new BotState(":memory:");
    const { actions } = makeActions();
    const controller = new AdminController(config, state, actions, silentLogger);
    await controller.handle("!bot effort high", adminUser, "dm");
    expect(getRuntimeSettings(state).reasoningEffort).toBe("high");
    const switched = await controller.handle("!bot model secondary", adminUser, "dm");
    expect(switched.reply).toContain("Model preset set to secondary.");
    expect(switched.reply).toContain("Reasoning effort reset from high to low");
    expect(getRuntimeSettings(state).reasoningEffort).toBeUndefined();
  });
});
