import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadBotConfig } from "../src/config.ts";

function baseEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    WIRED_SERVER_URL: "wired://localhost:2000",
    WIRED_USERNAME: "mcp",
    WIRED_PASSWORD: "not-used",
    ...overrides,
  };
}

describe("bot identity configuration", () => {
  test("defaults nick to username and status to wired-bot", () => {
    const config = loadBotConfig(baseEnv(), { loadDotEnv: false });
    expect(config.wired.nick).toBe("mcp");
    expect(config.wired.status).toBe("wired-bot");
  });

  test("BOT_NICK and BOT_STATUS set identity and override WIRED fallbacks", () => {
    const config = loadBotConfig(
      baseEnv({
        WIRED_NICK: "wiredfallback",
        WIRED_STATUS: "wired status",
        BOT_NICK: "  helper  ",
        BOT_STATUS: "  testing bot  ",
      }),
      { loadDotEnv: false },
    );
    expect(config.wired.nick).toBe("helper");
    expect(config.wired.status).toBe("testing bot");
  });

  test("falls back to WIRED_NICK and WIRED_STATUS when BOT vars are absent or empty", () => {
    const wiredFallback = loadBotConfig(
      baseEnv({ WIRED_NICK: "wirednick", WIRED_STATUS: "wired status" }),
      { loadDotEnv: false },
    );
    expect(wiredFallback.wired.nick).toBe("wirednick");
    expect(wiredFallback.wired.status).toBe("wired status");

    const emptyBot = loadBotConfig(
      baseEnv({ WIRED_NICK: "wirednick", WIRED_STATUS: "wired status", BOT_NICK: "", BOT_STATUS: "" }),
      { loadDotEnv: false },
    );
    expect(emptyBot.wired.nick).toBe("wirednick");
    expect(emptyBot.wired.status).toBe("");
  });

  test("rejects control characters and newlines in nick or status", () => {
    expect(() => loadBotConfig(baseEnv({ BOT_NICK: "bad\nnick" }), { loadDotEnv: false })).toThrow();
    expect(() => loadBotConfig(baseEnv({ BOT_STATUS: "bad\x1cstatus" }), { loadDotEnv: false })).toThrow();
  });
});

describe("bot icon configuration", () => {
  test("loads BOT_ICON_PATH into base64 and byte count", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wired-bot-config-"));
    const file = path.join(dir, "icon.png");
    const bytes = Buffer.from([0x01, 0x02, 0x03, 0x04]);
    writeFileSync(file, bytes);
    try {
      const config = loadBotConfig(baseEnv({ BOT_ICON_PATH: file }), { loadDotEnv: false });
      expect(config.icon).toEqual({ path: file, bytes: 4, base64: bytes.toString("base64") });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects missing, empty, and oversized icon files", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wired-bot-config-"));
    const empty = path.join(dir, "empty.png");
    const big = path.join(dir, "big.png");
    writeFileSync(empty, Buffer.alloc(0));
    writeFileSync(big, Buffer.alloc(180_001));
    try {
      expect(() => loadBotConfig(baseEnv({ BOT_ICON_PATH: path.join(dir, "missing.png") }), { loadDotEnv: false })).toThrow();
      expect(() => loadBotConfig(baseEnv({ BOT_ICON_PATH: empty }), { loadDotEnv: false })).toThrow();
      expect(() => loadBotConfig(baseEnv({ BOT_ICON_PATH: big }), { loadDotEnv: false })).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("plugin LLM configuration", () => {
  test("parses plugin LLM concurrency and per-minute limits", () => {
    const defaults = loadBotConfig(baseEnv(), { loadDotEnv: false });
    expect(defaults.plugins.llmMaxConcurrent).toBe(2);
    expect(defaults.plugins.llmMaxPerMinute).toBe(12);

    const custom = loadBotConfig(
      baseEnv({ BOT_PLUGIN_LLM_MAX_CONCURRENT: "5", BOT_PLUGIN_LLM_MAX_PER_MINUTE: "0" }),
      { loadDotEnv: false },
    );
    expect(custom.plugins.llmMaxConcurrent).toBe(5);
    expect(custom.plugins.llmMaxPerMinute).toBe(0);

    expect(() =>
      loadBotConfig(baseEnv({ BOT_PLUGIN_LLM_MAX_CONCURRENT: "0" }), { loadDotEnv: false }),
    ).toThrow();
    expect(() =>
      loadBotConfig(baseEnv({ BOT_PLUGIN_LLM_MAX_PER_MINUTE: "-1" }), { loadDotEnv: false }),
    ).toThrow();
  });
});

describe("LLM effort and prompt cache configuration", () => {
  test("defaults reasoning effort to low, Muse levels, and prompt cache key", () => {
    const config = loadBotConfig(
      baseEnv({
        BOT_LLM_BASE_URL: "http://127.0.0.1:1/v1",
        BOT_LLM_MODEL: "muse-glimmer",
      }),
      { loadDotEnv: false },
    );
    expect(config.llm.reasoningEffort).toBe("low");
    expect(config.llm.effortLevels).toEqual(["low", "medium", "high", "xhigh"]);
    expect(config.llm.promptCacheKey).toBe("wired-bot:{conversation}");
    const preset = config.llm.presets.get("default");
    expect(preset?.effortLevels).toEqual(["low", "medium", "high", "xhigh"]);
    expect(preset?.disableMode).toBe("lowest");
  });

  test("accepts explicit effort, disabled aliases, custom levels, and per-preset efforts", () => {
    const high = loadBotConfig(
      baseEnv({
        BOT_LLM_BASE_URL: "http://127.0.0.1:1/v1",
        BOT_LLM_MODEL: "test-model",
        BOT_LLM_REASONING_EFFORT: "high",
      }),
      { loadDotEnv: false },
    );
    expect(high.llm.reasoningEffort).toBe("high");
    expect(high.llm.presets.get("default")?.disableMode).toBe("fields");

    const disabled = loadBotConfig(
      baseEnv({
        BOT_LLM_BASE_URL: "http://127.0.0.1:1/v1",
        BOT_LLM_MODEL: "test-model",
        BOT_LLM_REASONING_EFFORT: "off",
      }),
      { loadDotEnv: false },
    );
    expect(disabled.llm.reasoningEffort).toBe("disabled");

    const custom = loadBotConfig(
      baseEnv({
        BOT_LLM_BASE_URL: "http://127.0.0.1:1/v1",
        BOT_LLM_PRESETS: JSON.stringify({
          default: { model: "test-model", efforts: ["low", "high"] },
        }),
        BOT_LLM_REASONING_EFFORT: "high",
      }),
      { loadDotEnv: false },
    );
    expect(custom.llm.presets.get("default")?.effortLevels).toEqual(["low", "high"]);

    const cacheOff = loadBotConfig(
      baseEnv({ BOT_LLM_PROMPT_CACHE_KEY: "off" }),
      { loadDotEnv: false },
    );
    expect(cacheOff.llm.promptCacheKey).toBeUndefined();
  });

  test("implicit default effort picks lowest allowed when low is restricted", () => {
    const envLevels = loadBotConfig(
      baseEnv({
        BOT_LLM_BASE_URL: "http://127.0.0.1:1/v1",
        BOT_LLM_MODEL: "test-model",
        BOT_LLM_EFFORT_LEVELS: "medium,high",
      }),
      { loadDotEnv: false },
    );
    expect(envLevels.llm.reasoningEffort).toBe("medium");

    const presetLevels = loadBotConfig(
      baseEnv({
        BOT_LLM_BASE_URL: "http://127.0.0.1:1/v1",
        BOT_LLM_PRESETS: JSON.stringify({
          default: { model: "test-model", efforts: ["medium", "high"] },
        }),
      }),
      { loadDotEnv: false },
    );
    expect(presetLevels.llm.reasoningEffort).toBe("medium");
  });

  test("rejects unsupported effort levels", () => {
    expect(() =>
      loadBotConfig(
        baseEnv({
          BOT_LLM_BASE_URL: "http://127.0.0.1:1/v1",
          BOT_LLM_MODEL: "test-model",
          BOT_LLM_REASONING_EFFORT: "max",
        }),
        { loadDotEnv: false },
      ),
    ).toThrow();
    expect(() =>
      loadBotConfig(
        baseEnv({
          BOT_LLM_BASE_URL: "http://127.0.0.1:1/v1",
          BOT_LLM_MODEL: "muse-glimmer",
          BOT_LLM_EFFORT_LEVELS: "low,high",
          BOT_LLM_REASONING_EFFORT: "medium",
        }),
        { loadDotEnv: false },
      ),
    ).toThrow();
  });
});
