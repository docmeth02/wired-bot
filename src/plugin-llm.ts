import { LLM_PRESET_NAME_PATTERN, normalizeEffort, type BotConfig, type LlmPreset } from "./config.ts";
import { LlmError, type ChatMessage, type CompleteRequest, type LlmUsage } from "./llm.ts";
import type { Logger } from "./log.ts";
import type {
  PluginLlm,
  PluginLlmRequest,
  PluginLlmResult,
  PluginMode,
} from "./plugin.ts";
import { currentPluginSignal } from "./plugin-actions.ts";

export const PLUGIN_LLM_MAX_MESSAGES = 16;
export const PLUGIN_LLM_MAX_INPUT_BYTES = 64 * 1024;
export const PLUGIN_LLM_DEFAULT_MAX_OUTPUT_TOKENS = 1024;
export const PLUGIN_LLM_MAX_OUTPUT_TOKENS = 4096;

const PLUGIN_LLM_WINDOW_MS = 60_000;

export interface PluginLlmBackend {
  complete(presetName: string, request: CompleteRequest): Promise<string>;
}

export interface PluginLlmDefaults {
  preset: string;
  reasoningEffort: string;
}

export interface PluginLlmOptions {
  name: string;
  mode: PluginMode;
  config: BotConfig;
  llm: PluginLlmBackend;
  logger: Logger;
  /** Current effective chat preset/effort, read atomically at call time. */
  defaults?: () => PluginLlmDefaults;
  /** Injectable clock for deterministic rate-limit tests. */
  now?: () => number;
}

export interface PluginLlmHandle extends PluginLlm {
  dispose(): void;
}

interface PreparedRequest {
  messages: ChatMessage[];
  inputBytes: number;
}

interface ResolvedModel {
  preset: LlmPreset;
  reasoningEffort: string;
  maxOutputTokens: number;
}

function invalidRequest(message: string): LlmError {
  return new LlmError(message, "invalid_request");
}

function configError(message: string): LlmError {
  return new LlmError(message, "config");
}

function buildMessages(request: PluginLlmRequest): PreparedRequest {
  if (request === null || typeof request !== "object" || Array.isArray(request)) {
    throw invalidRequest("LLM request must be an object");
  }
  const hasPrompt = request.prompt !== undefined;
  const hasMessages = request.messages !== undefined;
  if (hasPrompt === hasMessages) {
    throw invalidRequest("Provide exactly one of prompt or messages");
  }
  let system: string | undefined;
  if (request.system !== undefined) {
    if (typeof request.system !== "string" || request.system.trim().length === 0) {
      throw invalidRequest("system must be a non-empty string");
    }
    system = request.system;
  }
  const supplied: Array<{ role: "user" | "assistant"; content: string }> = [];
  if (hasPrompt) {
    if (typeof request.prompt !== "string" || request.prompt.trim().length === 0) {
      throw invalidRequest("prompt must be a non-empty string");
    }
    supplied.push({ role: "user", content: request.prompt });
  } else {
    if (!Array.isArray(request.messages) || request.messages.length === 0) {
      throw invalidRequest("messages must be a non-empty array");
    }
    for (const message of request.messages) {
      if (message === null || typeof message !== "object" || Array.isArray(message)) {
        throw invalidRequest("each message must be an object");
      }
      if (message.role !== "user" && message.role !== "assistant") {
        throw invalidRequest("message role must be user or assistant");
      }
      if (typeof message.content !== "string" || message.content.trim().length === 0) {
        throw invalidRequest("message content must be a non-empty string");
      }
      supplied.push({ role: message.role, content: message.content });
    }
  }
  const messages: ChatMessage[] = [];
  let inputBytes = 0;
  const add = (message: ChatMessage): void => {
    if (messages.length >= PLUGIN_LLM_MAX_MESSAGES) {
      throw invalidRequest(`request exceeds ${PLUGIN_LLM_MAX_MESSAGES} messages`);
    }
    const content = message.content ?? "";
    inputBytes += Buffer.byteLength(content, "utf8");
    if (inputBytes > PLUGIN_LLM_MAX_INPUT_BYTES) {
      throw invalidRequest(`request exceeds ${PLUGIN_LLM_MAX_INPUT_BYTES} UTF-8 bytes`);
    }
    messages.push(message);
  };
  if (system !== undefined) add({ role: "system", content: system });
  for (const message of supplied) add({ role: message.role, content: message.content });
  return { messages, inputBytes };
}

function sanitizeLlmError(error: unknown): LlmError {
  if (!(error instanceof LlmError)) return new LlmError("LLM request failed", "error");
  switch (error.kind) {
    case "invalid_request":
      return new LlmError("Invalid plugin LLM request", "invalid_request");
    case "dry_run":
      return new LlmError("Plugin LLM calls are disabled in dry-run mode", "dry_run");
    case "busy":
      return new LlmError("Plugin LLM concurrency limit reached", "busy");
    case "rate_limit":
      return new LlmError("Plugin LLM rate limit reached", "rate_limit");
    case "disposed":
      return new LlmError("Plugin LLM is disposed", "disposed");
    case "empty":
      return new LlmError("LLM returned no text", "empty");
    case "timeout":
      return new LlmError("LLM request timed out", "timeout");
    case "aborted":
      return new LlmError("LLM request aborted", "aborted");
    case "config":
      return configError("LLM configuration error");
    case "http":
      return new LlmError(
        error.status !== undefined ? `LLM request failed (HTTP ${error.status})` : "LLM request failed",
        "http",
        error.status !== undefined ? { status: error.status } : undefined,
      );
    case "network":
      return new LlmError("LLM request failed", "network");
    case "invalid_response":
      return new LlmError("LLM returned an invalid response", "invalid_response");
    default:
      return new LlmError("LLM request failed", "error");
  }
}

export function createPluginLlm(options: PluginLlmOptions): PluginLlmHandle {
  const { name, mode, config, llm, logger, defaults } = options;
  const now = options.now ?? (() => Date.now());
  let disposed = false;
  let activeCount = 0;
  const activeControllers = new Set<AbortController>();
  const callTimestamps: number[] = [];

  const defaultModel = (): PluginLlmDefaults => {
    if (!defaults) {
      return { preset: config.llm.defaultPreset, reasoningEffort: config.llm.reasoningEffort };
    }
    try {
      const value = defaults();
      if (
        value === null ||
        typeof value !== "object" ||
        typeof value.preset !== "string" ||
        typeof value.reasoningEffort !== "string"
      ) {
        throw configError("LLM defaults are unavailable");
      }
      return value;
    } catch (error) {
      if (error instanceof LlmError) throw error;
      throw configError("LLM defaults are unavailable");
    }
  };

  const resolveModel = (request: PluginLlmRequest): ResolvedModel => {
    const fallback = defaultModel();
    const rawPreset = request.preset !== undefined ? request.preset : fallback.preset;
    if (typeof rawPreset !== "string") throw invalidRequest("preset must be a string");
    const presetName = rawPreset.trim().toLowerCase();
    if (!LLM_PRESET_NAME_PATTERN.test(presetName)) throw configError("Invalid LLM preset name");
    const preset = config.llm.presets.get(presetName);
    if (!preset) throw configError(`LLM preset "${presetName}" is not configured`);

    const rawEffort = request.reasoningEffort !== undefined ? request.reasoningEffort : fallback.reasoningEffort;
    if (typeof rawEffort !== "string") throw invalidRequest("reasoningEffort must be a string");
    const effort = normalizeEffort(rawEffort);
    const allowedEfforts = [...preset.effortLevels, "disabled"];
    let reasoningEffort: string;
    if (allowedEfforts.includes(effort)) {
      reasoningEffort = effort;
    } else if (request.reasoningEffort !== undefined) {
      throw invalidRequest(`Unsupported reasoning effort for preset ${preset.name}`);
    } else {
      reasoningEffort = preset.effortLevels.includes("low")
        ? "low"
        : (preset.effortLevels[0] ?? "disabled");
    }

    let maxOutputTokens: number;
    const presetMax =
      preset.maxOutputTokens !== undefined ? Math.max(1, Math.floor(preset.maxOutputTokens)) : undefined;
    if (request.maxOutputTokens !== undefined) {
      const value = request.maxOutputTokens;
      if (!Number.isSafeInteger(value) || value < 1 || value > PLUGIN_LLM_MAX_OUTPUT_TOKENS) {
        throw invalidRequest(`maxOutputTokens must be an integer from 1 to ${PLUGIN_LLM_MAX_OUTPUT_TOKENS}`);
      }
      maxOutputTokens = presetMax !== undefined ? Math.min(value, presetMax) : value;
    } else {
      maxOutputTokens = Math.min(presetMax ?? PLUGIN_LLM_DEFAULT_MAX_OUTPUT_TOKENS, PLUGIN_LLM_MAX_OUTPUT_TOKENS);
    }
    return { preset, reasoningEffort, maxOutputTokens };
  };

  const pruneRateWindow = (now: number): void => {
    while (callTimestamps.length > 0 && callTimestamps[0] <= now - PLUGIN_LLM_WINDOW_MS) {
      callTimestamps.shift();
    }
  };

  const checkLimits = (): void => {
    if (activeCount >= config.plugins.llmMaxConcurrent) {
      throw new LlmError("Plugin LLM concurrency limit reached", "busy");
    }
    if (config.plugins.llmMaxPerMinute > 0) {
      const current = now();
      pruneRateWindow(current);
      if (callTimestamps.length >= config.plugins.llmMaxPerMinute) {
        throw new LlmError("Plugin LLM rate limit reached", "rate_limit");
      }
      callTimestamps.push(current);
    }
  };

  const complete = async (request: PluginLlmRequest): Promise<PluginLlmResult> => {
    if (disposed) throw new LlmError("Plugin LLM is disposed", "disposed");
    if (request === null || typeof request !== "object" || Array.isArray(request)) {
      throw invalidRequest("LLM request must be an object");
    }
    const contextualSignal = currentPluginSignal();
    const activeSignal = request.signal ?? contextualSignal;
    if (activeSignal?.aborted) {
      throw new LlmError("LLM request aborted", "aborted");
    }
    const prepared = buildMessages(request);
    if (mode === "dry-run") {
      throw new LlmError("Plugin LLM calls are disabled in dry-run mode", "dry_run");
    }
    const resolved = resolveModel(request);
    checkLimits();

    const { preset, reasoningEffort, maxOutputTokens } = resolved;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new LlmError("LLM request timed out", "timeout"));
    }, preset.timeoutMs);
    (timer as { unref?: () => void }).unref?.();

    const listeners: Array<{ signal: AbortSignal; listener: () => void }> = [];
    const forwardAbort = (signal: AbortSignal | undefined): void => {
      if (!signal) return;
      if (signal.aborted) {
        controller.abort(signal.reason);
        return;
      }
      const listener = (): void => controller.abort(signal.reason);
      signal.addEventListener("abort", listener, { once: true });
      listeners.push({ signal, listener });
    };
    // Supplying a request signal opts out of the handler's lifecycle signal so
    // detached background work is controlled by its own AbortController.
    forwardAbort(activeSignal);

    activeCount++;
    activeControllers.add(controller);
    const startedAt = performance.now();
    let usage: LlmUsage | undefined;
    let reasoningChars = 0;
    try {
      let text: string;
      try {
        text = await llm.complete(preset.name, {
          messages: prepared.messages,
          signal: controller.signal,
          reasoningEffort,
          maxOutputTokens,
          onMetrics: (metrics) => {
            reasoningChars += metrics.reasoningChars;
            if (metrics.usage) usage = metrics.usage;
          },
        });
      } catch (error) {
        if (timedOut) throw new LlmError("LLM request timed out", "timeout");
        if (disposed) throw new LlmError("Plugin LLM is disposed", "disposed");
        if (activeSignal?.aborted) throw new LlmError("LLM request aborted", "aborted");
        throw sanitizeLlmError(error);
      }
      if (text.trim().length === 0) {
        throw new LlmError("LLM returned no text", "empty");
      }
      const durationMs = Math.round(performance.now() - startedAt);
      logger.info("plugin LLM complete", {
        plugin: name,
        preset: preset.name,
        model: preset.model,
        durationMs,
        messages: prepared.messages.length,
        inputBytes: prepared.inputBytes,
        outputChars: text.length,
        reasoningChars,
        ...(usage ? { usage } : {}),
      });
      return {
        text,
        preset: preset.name,
        model: preset.model,
        durationMs,
        ...(usage ? { usage } : {}),
      };
    } catch (error) {
      const safe = sanitizeLlmError(error);
      logger.warn("plugin LLM failed", {
        plugin: name,
        preset: preset.name,
        model: preset.model,
        kind: safe.kind,
        ...(safe.status !== undefined ? { status: safe.status } : {}),
        durationMs: Math.round(performance.now() - startedAt),
      });
      throw safe;
    } finally {
      clearTimeout(timer);
      for (const { signal, listener } of listeners) {
        signal.removeEventListener("abort", listener);
      }
      activeControllers.delete(controller);
      activeCount--;
    }
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const controller of activeControllers) {
      controller.abort(new LlmError("Plugin LLM is disposing", "disposed"));
    }
    activeControllers.clear();
    callTimestamps.length = 0;
  };

  return { complete, dispose };
}
