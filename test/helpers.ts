import type { EntryInfo } from "@wired/client";
import { WiredError } from "@wired/client";
import type { Clock } from "../src/budget.ts";
import { loadBotConfig, type BotConfig } from "../src/config.ts";
import type { RendererPort } from "../src/wired-port.ts";

export function makeConfig(overrides: Record<string, string> = {}): BotConfig {
  const env: NodeJS.ProcessEnv = {
    WIRED_SERVER_URL: "wired://localhost:2000",
    WIRED_USERNAME: "bot",
    WIRED_PASSWORD: "not-used",
    WIRED_NICK: "wiredbot",
    BOT_ALLOW_WRITE: "1",
    BOT_ALLOW_NEWS: "1",
    BOT_STATE_DB: ":memory:",
    BOT_PLUGINS: "",
    BOT_ADMIN_ALLOWLIST: "admin",
    BOT_ADMIN_PREFIX: "!bot",
    BOT_WAKE_PREFIXES: "!bot",
    BOT_STREAM_CADENCE_MS: "10",
    BOT_EDIT_BUDGET_PER_WINDOW: "27",
    BOT_WINDOW_MS: "1000",
    BOT_ENTRIES_BUDGET: "50",
    BOT_WRITE_BUDGET: "8",
    BOT_REACTION_BUDGET: "27",
    BOT_LLM_BASE_URL: "http://127.0.0.1:1/v1",
    BOT_LLM_MODEL: "test-model",
    BOT_LLM_DEFAULT_PRESET: "default",
    BOT_CONTEXT_MESSAGES: "10",
    BOT_CONTEXT_MAX_BYTES: "4000",
    BOT_USER_COOLDOWN_MS: "0",
    BOT_QUEUE_MAX: "5",
    BOT_QUEUE_MAX_AGE_MS: "60000",
    ...overrides,
  };
  return loadBotConfig(env, { loadDotEnv: false, cwd: process.cwd() });
}

export class FakeClock implements Clock {
  nowMs = 0;
  sleeps: number[] = [];

  now(): number {
    return this.nowMs;
  }

  async sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    if (ms > 0) this.nowMs += ms;
    await Promise.resolve();
  }
}

export interface PortCall {
  op: string;
  [key: string]: unknown;
}

export interface FakePortOptions {
  maxTextBytes?: number;
  lineLimit?: number;
  canStyle?: boolean;
  canReply?: boolean;
  canReact?: boolean;
  onSendChat?: (chatId: number, text: string, attrs: unknown) => Promise<{ id?: string } | void>;
  onSendPrivate?: (userId: number, text: string, attrs: unknown) => Promise<void>;
  onWriteBoard?: (conversation: string, text: string, attrs: unknown) => Promise<{ id?: string } | void>;
  onEditEntry?: (entryId: string, text: string, attrs: unknown) => Promise<void>;
  onPostNews?: (text: string) => Promise<void>;
  onEntries?: (conversation: string, options?: { after?: string; limit?: number }) => Promise<EntryInfo[]>;
}

export class FakeRendererPort implements RendererPort {
  maxTextBytes: number;
  lineLimit: number;
  canStyle: boolean;
  canReply: boolean;
  canReact: boolean;
  calls: PortCall[] = [];
  nextId = 1;
  options: FakePortOptions;

  constructor(options: FakePortOptions = {}) {
    this.options = options;
    this.maxTextBytes = options.maxTextBytes ?? 500;
    this.lineLimit = options.lineLimit ?? 100;
    this.canStyle = options.canStyle ?? true;
    this.canReply = options.canReply ?? true;
    this.canReact = options.canReact ?? true;
  }

  async sendChat(chatId: number, text: string, attributes: unknown): Promise<{ id?: string }> {
    this.calls.push({ op: "sendChat", chatId, text, attributes });
    if (this.options.onSendChat) {
      const result = await this.options.onSendChat(chatId, text, attributes);
      if (result && "id" in result) return result;
      return {};
    }
    return { id: `chat-${this.nextId++}` };
  }

  async sendPrivate(userId: number, text: string, attributes: unknown): Promise<void> {
    this.calls.push({ op: "sendPrivate", userId, text, attributes });
    if (this.options.onSendPrivate) await this.options.onSendPrivate(userId, text, attributes);
  }

  async writeBoard(conversation: string, text: string, attributes: unknown): Promise<{ id?: string }> {
    this.calls.push({ op: "writeBoard", conversation, text, attributes });
    if (this.options.onWriteBoard) {
      const result = await this.options.onWriteBoard(conversation, text, attributes);
      if (result && "id" in result) return result;
      return {};
    }
    return { id: `board-${this.nextId++}` };
  }

  async editEntry(entryId: string, text: string, attributes: unknown): Promise<void> {
    this.calls.push({ op: "editEntry", entryId, text, attributes });
    if (this.options.onEditEntry) await this.options.onEditEntry(entryId, text, attributes);
  }

  async postNews(text: string): Promise<void> {
    this.calls.push({ op: "postNews", text });
    if (this.options.onPostNews) await this.options.onPostNews(text);
  }

  async react(entryId: string, emoji: string): Promise<void> {
    this.calls.push({ op: "react", entryId, emoji });
  }

  async entries(conversation: string, options?: { after?: string; limit?: number }): Promise<EntryInfo[]> {
    this.calls.push({ op: "entries", conversation, options });
    if (this.options.onEntries) return this.options.onEntries(conversation, options);
    return [];
  }
}

export function wiredError(code: number | string, details?: Record<string, unknown>): WiredError {
  return new WiredError(code, String(code), details ? { details } : undefined);
}
