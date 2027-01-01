import type { BotConfig, LlmPreset } from "./config.ts";
import type { Logger } from "./log.ts";

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface LlmUsage {
  promptTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
}

export interface LlmMetrics {
  round: number;
  durationMs: number;
  firstContentMs?: number;
  contentChars: number;
  reasoningChars: number;
  toolCalls: number;
  toolNames: string[];
  stream: boolean;
  usage?: LlmUsage;
}

export interface CompleteRequest {
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  onText?: (accumulated: string) => void;
  executeTool?: (name: string, argsJson: string) => Promise<string>;
  signal?: AbortSignal;
  promptCacheKey?: string;
  reasoningEffort?: string;
  maxOutputTokens?: number;
  onMetrics?: (metrics: LlmMetrics) => void;
}

export class LlmError extends Error {
  readonly status?: number;
  readonly kind: string;

  constructor(message: string, kind: string, options?: { status?: number; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "LlmError";
    this.kind = kind;
    if (options?.status !== undefined) this.status = options.status;
  }
}

interface RoundResult {
  content: string;
  toolCalls: ToolCall[];
  usedTools: boolean;
}

interface ParsedStreamResult {
  content: string;
  toolCalls: ToolCall[];
  reasoningChars: number;
  usage?: LlmUsage;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readUsage(payload: unknown): LlmUsage | undefined {
  if (!isObject(payload) || !isObject(payload.usage)) return undefined;
  const usage = payload.usage;
  const result: LlmUsage = {};
  if (typeof usage.prompt_tokens === "number") result.promptTokens = usage.prompt_tokens;
  if (typeof usage.completion_tokens === "number") result.completionTokens = usage.completion_tokens;
  if (isObject(usage.prompt_tokens_details) && typeof usage.prompt_tokens_details.cached_tokens === "number") {
    result.cachedTokens = usage.prompt_tokens_details.cached_tokens;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function parseToolCalls(raw: unknown): ToolCall[] {
  if (!Array.isArray(raw)) return [];
  const calls: ToolCall[] = [];
  for (const item of raw) {
    if (!isObject(item)) continue;
    const fn = item.function;
    if (!isObject(fn)) continue;
    if (typeof fn.name !== "string" || fn.name.length === 0) continue;
    const id = typeof item.id === "string" && item.id.length > 0 ? item.id : `call_${calls.length}`;
    const args = typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {});
    calls.push({ id, type: "function", function: { name: fn.name, arguments: args } });
  }
  return calls;
}

function parseNonStreamingJson(payload: unknown): { content: string; toolCalls: ToolCall[]; reasoningChars: number } {
  if (!isObject(payload) || !Array.isArray(payload.choices) || payload.choices.length === 0) {
    throw new LlmError("LLM response has no choices", "invalid_response");
  }
  const choice = payload.choices[0];
  if (!isObject(choice) || !isObject(choice.message)) {
    throw new LlmError("LLM response has no message", "invalid_response");
  }
  const message = choice.message;
  const content = typeof message.content === "string" ? message.content : "";
  let reasoningChars = 0;
  if (typeof message.reasoning_content === "string") reasoningChars += message.reasoning_content.length;
  if (typeof message.reasoning === "string") reasoningChars += message.reasoning.length;
  return { content, toolCalls: parseToolCalls(message.tool_calls), reasoningChars };
}

interface ToolAccumulator {
  id: string;
  name: string;
  arguments: string;
}

interface StreamState {
  content: string;
  tools: Map<number, ToolAccumulator>;
  reasoningChars: number;
}

function applyStreamChunk(payload: unknown, state: StreamState): void {
  if (!isObject(payload) || !Array.isArray(payload.choices)) return;
  for (const choice of payload.choices) {
    if (!isObject(choice)) continue;
    const delta = choice.delta;
    if (!isObject(delta)) continue;
    if (typeof delta.content === "string") {
      state.content += delta.content;
    }
    if (typeof delta.reasoning_content === "string") state.reasoningChars += delta.reasoning_content.length;
    if (typeof delta.reasoning === "string") state.reasoningChars += delta.reasoning.length;
    if (Array.isArray(delta.tool_calls)) {
      delta.tool_calls.forEach((item, arrayIndex) => {
        if (!isObject(item)) return;
        const index = typeof item.index === "number" ? item.index : arrayIndex;
        let acc = state.tools.get(index);
        if (!acc) {
          acc = { id: "", name: "", arguments: "" };
          state.tools.set(index, acc);
        }
        if (typeof item.id === "string" && item.id.length > 0) acc.id = item.id;
        if (isObject(item.function)) {
          if (typeof item.function.name === "string") acc.name += item.function.name;
          if (typeof item.function.arguments === "string") acc.arguments += item.function.arguments;
        }
      });
    }
  }
}

function collectToolCalls(tools: Map<number, ToolAccumulator>): ToolCall[] {
  return [...tools.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, entry]) => entry.name.length > 0)
    .map(([index, entry]) => ({
      id: entry.id || `call_${index}`,
      type: "function" as const,
      function: { name: entry.name, arguments: entry.arguments || "{}" },
    }));
}

export class LlmClient {
  private readonly config: BotConfig;
  private readonly logger: Logger;
  private readonly fetchImpl: typeof fetch;
  private readonly toolsDisabled = new Set<string>();
  private readonly disableWarned = new Set<string>();

  constructor(config: BotConfig, logger: Logger, fetchImpl: typeof fetch = fetch) {
    this.config = config;
    this.logger = logger;
    this.fetchImpl = fetchImpl;
  }

  async complete(presetName: string, request: CompleteRequest): Promise<string> {
    const preset = this.config.llm.presets.get(presetName);
    if (!preset) throw new LlmError(`Unknown LLM preset: ${presetName}`, "config");
    const messages: ChatMessage[] = [...request.messages];
    const allowTools =
      this.config.llm.tools &&
      !this.toolsDisabled.has(preset.name) &&
      request.tools !== undefined &&
      request.tools.length > 0 &&
      request.executeTool !== undefined;
    const maxRounds = Math.max(0, this.config.llm.maxToolRounds);
    for (let round = 0; round <= maxRounds; round++) {
      const useTools = allowTools && round < maxRounds && request.tools !== undefined;
      const result = await this.requestWithFallbacks(
        preset,
        messages,
        useTools ? request.tools : undefined,
        request,
        round,
      );
      if (result.toolCalls.length > 0 && useTools && request.executeTool) {
        messages.push({
          role: "assistant",
          content: result.content.length > 0 ? result.content : null,
          tool_calls: result.toolCalls,
        });
        for (const call of result.toolCalls) {
          let toolResult: string;
          try {
            toolResult = await request.executeTool(call.function.name, call.function.arguments);
          } catch (error) {
            toolResult = `Tool error: ${error instanceof Error ? error.message : String(error)}`;
          }
          messages.push({ role: "tool", tool_call_id: call.id, content: toolResult });
        }
        continue;
      }
      return result.content;
    }
    throw new LlmError("Tool loop exceeded maximum rounds", "tool_loop");
  }

  private async requestWithFallbacks(
    preset: LlmPreset,
    messages: ChatMessage[],
    tools: ToolDefinition[] | undefined,
    request: CompleteRequest,
    round: number,
  ): Promise<RoundResult> {
    let stream = this.config.llm.stream;
    let useTools = tools;
    let includeUsage = stream;
    let disableFields = true;
    let lastError: LlmError | undefined;
    for (let attempt = 0; attempt < 7; attempt++) {
      try {
        const result = await this.requestRound(
          preset,
          messages,
          useTools,
          request,
          round,
          stream,
          includeUsage,
          disableFields,
        );
        if (stream && result.content.length === 0 && result.toolCalls.length === 0) {
          stream = false;
          includeUsage = false;
          continue;
        }
        return result;
      } catch (error) {
        if (!(error instanceof LlmError)) throw error;
        lastError = error;
        const status = error.status;
        const rejectedStatus = status !== undefined && [400, 404, 422, 501].includes(status);
        if (rejectedStatus) {
          if (includeUsage && stream) {
            includeUsage = false;
            continue;
          }
          if (
            disableFields &&
            request.reasoningEffort === "disabled" &&
            preset.disableMode === "fields"
          ) {
            disableFields = false;
            continue;
          }
          if (stream) {
            stream = false;
            includeUsage = false;
            continue;
          }
          if (useTools !== undefined) {
            this.toolsDisabled.add(preset.name);
            this.logger.warn("endpoint rejected tools; retrying without tools", {
              preset: preset.name,
              status,
            });
            useTools = undefined;
            stream = this.config.llm.stream;
            includeUsage = stream;
            disableFields = true;
            continue;
          }
          throw error;
        }
        if (stream && (error.kind === "network" || error.kind === "timeout" || error.kind === "invalid_response")) {
          stream = false;
          includeUsage = false;
          continue;
        }
        throw error;
      }
    }
    throw lastError ?? new LlmError("LLM request failed after fallback attempts", "fallback");
  }

  private async requestRound(
    preset: LlmPreset,
    messages: ChatMessage[],
    tools: ToolDefinition[] | undefined,
    request: CompleteRequest,
    round: number,
    stream: boolean,
    includeUsage: boolean,
    disableFields: boolean,
  ): Promise<RoundResult> {
    const body: Record<string, unknown> = {
      model: preset.model,
      messages,
      stream,
    };
    if (request.reasoningEffort) {
      if (request.reasoningEffort === "disabled") {
        if (preset.disableMode === "lowest") {
          const fallback = preset.effortLevels[0] ?? "low";
          body.reasoning_effort = fallback;
          if (!this.disableWarned.has(preset.name)) {
            this.disableWarned.add(preset.name);
            this.logger.warn("model cannot disable reasoning; using lowest effort", {
              preset: preset.name,
              model: preset.model,
              effort: fallback,
            });
          }
        } else if (disableFields) {
          body.reasoning_effort = "none";
          body.chat_template_kwargs = { enable_thinking: false, thinking: false };
          body.enable_thinking = false;
          body.thinking = { type: "disabled" };
          body.reasoning = { enabled: false };
        }
      } else {
        body.reasoning_effort = request.reasoningEffort;
      }
    }
    if (stream && includeUsage) body.stream_options = { include_usage: true };
    if (request.promptCacheKey) body.prompt_cache_key = request.promptCacheKey;
    if (tools && tools.length > 0) {
      body.tools = tools;
      body.tool_choice = "auto";
    }
    if (preset.temperature !== undefined) body.temperature = preset.temperature;
    const maxTokens = request.maxOutputTokens ?? preset.maxOutputTokens;
    if (maxTokens !== undefined) body.max_tokens = maxTokens;

    const startedAt = performance.now();
    let firstContentAt: number | undefined;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, preset.timeoutMs);
    const onExternalAbort = (): void => controller.abort();
    if (request.signal) {
      if (request.signal.aborted) controller.abort();
      else request.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: stream ? "text/event-stream, application/json" : "application/json",
      };
      if (preset.apiKey) headers.authorization = `Bearer ${preset.apiKey}`;
      if (request.promptCacheKey) headers["x-prompt-cache-key"] = request.promptCacheKey;
      let response: Response;
      try {
        response = await this.fetchImpl(preset.baseUrl, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (error) {
        if (timedOut) throw new LlmError(`LLM request timed out after ${preset.timeoutMs}ms`, "timeout", { cause: error });
        if (request.signal?.aborted) throw new LlmError("LLM request aborted", "aborted", { cause: error });
        throw new LlmError("LLM request failed", "network", { cause: error });
      }
      if (!response.ok) {
        let detail = "";
        try {
          detail = (await response.text()).slice(0, 300).replace(/\s+/g, " ");
        } catch {
          detail = "";
        }
        throw new LlmError(
          `LLM HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
          "http",
          { status: response.status },
        );
      }
      const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
      if (!stream || !contentType.includes("text/event-stream")) {
        const payload: unknown = await response.json();
        const parsed = parseNonStreamingJson(payload);
        const usage = readUsage(payload);
        if (usage) this.logger.debug("LLM usage", { ...usage });
        if (parsed.content.length > 0) {
          firstContentAt = performance.now();
          request.onText?.(parsed.content);
        }
        this.reportMetrics(request, {
          round,
          startedAt,
          firstContentAt,
          contentChars: parsed.content.length,
          reasoningChars: parsed.reasoningChars,
          toolCalls: parsed.toolCalls,
          stream,
          usage,
        });
        return {
          content: parsed.content,
          toolCalls: parsed.toolCalls,
          usedTools: tools !== undefined && tools.length > 0,
        };
      }
      const parsed = await this.readSse(response, request.onText, () => {
        if (firstContentAt === undefined) firstContentAt = performance.now();
      });
      if (parsed.usage) this.logger.debug("LLM usage", { ...parsed.usage });
      this.reportMetrics(request, {
        round,
        startedAt,
        firstContentAt,
        contentChars: parsed.content.length,
        reasoningChars: parsed.reasoningChars,
        toolCalls: parsed.toolCalls,
        stream,
        usage: parsed.usage,
      });
      return {
        content: parsed.content,
        toolCalls: parsed.toolCalls,
        usedTools: tools !== undefined && tools.length > 0,
      };
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  private reportMetrics(
    request: CompleteRequest,
    input: {
      round: number;
      startedAt: number;
      firstContentAt?: number;
      contentChars: number;
      reasoningChars: number;
      toolCalls: ToolCall[];
      stream: boolean;
      usage?: LlmUsage;
    },
  ): void {
    if (!request.onMetrics) return;
    request.onMetrics({
      round: input.round,
      durationMs: Math.round(performance.now() - input.startedAt),
      ...(input.firstContentAt !== undefined
        ? { firstContentMs: Math.round(input.firstContentAt - input.startedAt) }
        : {}),
      contentChars: input.contentChars,
      reasoningChars: input.reasoningChars,
      toolCalls: input.toolCalls.length,
      toolNames: input.toolCalls.map((call) => call.function.name),
      stream: input.stream,
      ...(input.usage ? { usage: input.usage } : {}),
    });
  }

  private async readSse(
    response: Response,
    onText?: (accumulated: string) => void,
    onFirstContent?: () => void,
  ): Promise<ParsedStreamResult> {
    if (!response.body) throw new LlmError("LLM streaming response has no body", "invalid_response");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const state: StreamState = { content: "", tools: new Map(), reasoningChars: 0 };
    let lastNotified = "";
    let usage: LlmUsage | undefined;
    let firstContentSeen = false;
    const handleEvent = (rawEvent: string): boolean => {
      const dataLines = rawEvent
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""));
      if (dataLines.length === 0) return false;
      const data = dataLines.join("\n").trim();
      if (!data) return false;
      if (data === "[DONE]") return true;
      let payload: unknown;
      try {
        payload = JSON.parse(data);
      } catch {
        return false;
      }
      applyStreamChunk(payload, state);
      const chunkUsage = readUsage(payload);
      if (chunkUsage) usage = chunkUsage;
      if (state.content !== lastNotified) {
        lastNotified = state.content;
        if (!firstContentSeen && state.content.length > 0) {
          firstContentSeen = true;
          onFirstContent?.();
        }
        onText?.(state.content);
      }
      return false;
    };
    try {
      let finished = false;
      while (!finished) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        buffer = buffer.replace(/\r\n/g, "\n").replace(/\r(?!$)/g, "\n");
        let separator = buffer.indexOf("\n\n");
        while (separator !== -1) {
          const event = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);
          if (handleEvent(event)) {
            finished = true;
            break;
          }
          separator = buffer.indexOf("\n\n");
        }
      }
      if (!finished && buffer.trim().length > 0) {
        handleEvent(buffer);
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // Stream already closed.
      }
    }
    return {
      content: state.content,
      toolCalls: collectToolCalls(state.tools),
      reasoningChars: state.reasoningChars,
      ...(usage ? { usage } : {}),
    };
  }
}
