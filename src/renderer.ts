import { WiredError, type OutgoingAttribute } from "@wired/client";
import type { BotBudgets, Clock } from "./budget.ts";
import { systemClock } from "./budget.ts";
import type { BotConfig } from "./config.ts";
import type { Logger } from "./log.ts";
import type { BotState } from "./state.ts";
import {
  formatWiredMarkdown,
  sliceFormatted,
  splitFormatted,
  truncatePlainText,
  type FormattedText,
} from "./style-adapter.ts";
import type { RendererPort } from "./wired-port.ts";

export type RenderTarget =
  | { kind: "chat"; chatId: number; editable: boolean; conversation: string; replyEntryId?: string }
  | { kind: "board"; conversation: string; replyEntryId?: string }
  | { kind: "dm"; userId: number; conversation: string }
  | { kind: "news"; conversation: string };

export interface RenderResult {
  entryId?: string;
  chunks: number;
  failed?: string;
  dryRun?: boolean;
}

export interface RenderSession {
  setText(markdown: string): void;
  finish(markdown?: string): Promise<RenderResult>;
}

export interface RendererOptions {
  port: RendererPort;
  config: BotConfig;
  budgets: BotBudgets;
  state: BotState;
  logger: Logger;
  dryRun?: boolean;
  clock?: Clock;
  onNewsPosted?: (text: string) => void;
}

interface SessionState {
  id: number;
  target: RenderTarget;
  buffer: string;
  final: boolean;
  resolved: boolean;
  resolve: (result: RenderResult) => void;
  entryId?: string;
  lastSentText?: string;
  sentInitial: boolean;
  editClosed: boolean;
  retry541: number;
  continuationChunks?: FormattedText[];
  continuationComputed: boolean;
  chunksSent: number;
}

type Plan =
  | { kind: "initial"; session: SessionState; chunk: FormattedText; continuation: FormattedText[] }
  | { kind: "edit"; session: SessionState; chunk: FormattedText; remaining: FormattedText[] }
  | { kind: "continuation"; session: SessionState; chunk: FormattedText }
  | { kind: "noneditable"; session: SessionState; chunks: FormattedText[] }
  | { kind: "queue-continuations"; session: SessionState; chunks: FormattedText[] };

interface PlanOutcome {
  done?: boolean;
  plan?: Plan;
  waitMs?: number;
}

function errorCode(error: unknown): string | number | undefined {
  if (error instanceof WiredError) return error.code;
  if (error && typeof error === "object" && "code" in error) {
    const value = error.code;
    if (typeof value === "string" || typeof value === "number") return value;
  }
  return undefined;
}

function retrySeconds(error: unknown): number | undefined {
  if (!(error instanceof WiredError)) return undefined;
  if (!error.details || typeof error.details !== "object" || !("retry" in error.details)) return undefined;
  const retry = error.details.retry;
  if (typeof retry === "number" && Number.isFinite(retry) && retry >= 0) return retry;
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function targetConversation(target: RenderTarget): string {
  switch (target.kind) {
    case "chat":
      return `c${target.chatId}`;
    case "board":
      return target.conversation;
    case "dm":
      return target.conversation;
    case "news":
      return target.conversation;
  }
}

function targetIsEditable(target: RenderTarget): boolean {
  if (target.kind === "chat") return target.editable;
  return target.kind === "board";
}

export class WiredRenderer {
  private readonly port: RendererPort;
  private readonly config: BotConfig;
  private readonly budgets: BotBudgets;
  private readonly state: BotState;
  private readonly logger: Logger;
  private readonly dryRun: boolean;
  private readonly clock: Clock;
  private readonly onNewsPosted?: (text: string) => void;
  private readonly sessions = new Map<number, SessionState>();
  private nextSessionId = 1;
  private pumping = false;
  private pendingKick = false;
  private stopped = false;
  private lastEditAt: number | undefined;

  constructor(options: RendererOptions) {
    this.port = options.port;
    this.config = options.config;
    this.budgets = options.budgets;
    this.state = options.state;
    this.logger = options.logger;
    this.dryRun = options.dryRun === true;
    this.clock = options.clock ?? systemClock;
    this.onNewsPosted = options.onNewsPosted;
    if (!this.dryRun && !this.config.allowWrite) {
      throw new WiredError("WRITE_DISABLED", "Wired writes are disabled (WIRED_ALLOW_WRITE=0)");
    }
  }

  createSession(target: RenderTarget): RenderSession {
    const { promise, resolve } = Promise.withResolvers<RenderResult>();
    const session: SessionState = {
      id: this.nextSessionId++,
      target,
      buffer: "",
      final: false,
      resolved: false,
      resolve,
      sentInitial: false,
      editClosed: false,
      retry541: 0,
      continuationComputed: false,
      chunksSent: 0,
    };
    this.sessions.set(session.id, session);
    return {
      setText: (markdown: string) => {
        if (session.resolved || session.final) return;
        session.buffer = markdown;
        this.kick();
      },
      finish: (markdown?: string) => {
        if (markdown !== undefined && !session.final) session.buffer = markdown;
        if (!session.final) {
          session.final = true;
          this.kick();
        }
        return promise;
      },
    };
  }

  async ackReaction(entryId: string, emoji: string): Promise<void> {
    if (!emoji || !this.port.canReact) return;
    if (this.dryRun) {
      this.logger.info("dry-run would add reaction", { entryId, emojiLength: emoji.length });
      return;
    }
    const wait = this.budgets.reaction.waitMs(this.clock.now());
    if (wait > 0) await this.clock.sleep(wait);
    if (!this.budgets.reaction.take(this.clock.now())) return;
    try {
      await this.port.react(entryId, emoji);
    } catch (error) {
      this.logger.warn("reaction failed", { entryId, code: errorCode(error) });
    }
  }

  stop(): void {
    this.stopped = true;
    for (const session of [...this.sessions.values()]) {
      this.finishSession(session, { chunks: session.chunksSent, failed: "stopped" });
    }
  }

  private kick(): void {
    if (this.pumping) {
      this.pendingKick = true;
      return;
    }
    void this.pump().catch((error) => {
      this.logger.error("renderer pump failed", { error: error instanceof Error ? error.message : String(error) });
    });
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.stopped) return;
    this.pumping = true;
    try {
      for (;;) {
        if (this.stopped || this.sessions.size === 0) break;
        const now = this.clock.now();
        let chosenPlan: Plan | undefined;
        let doneSession: SessionState | undefined;
        let earliestWait: number | undefined;
        for (const session of [...this.sessions.values()]) {
          if (session.resolved) continue;
          const outcome = this.planSession(session, now);
          if (outcome.done) {
            doneSession = session;
            break;
          }
          if (outcome.plan) {
            chosenPlan = outcome.plan;
            break;
          }
          if (outcome.waitMs !== undefined) {
            earliestWait = earliestWait === undefined ? outcome.waitMs : Math.min(earliestWait, outcome.waitMs);
          }
        }
        if (doneSession) {
          this.finishSession(doneSession, {
            ...(doneSession.entryId !== undefined ? { entryId: doneSession.entryId } : {}),
            chunks: doneSession.chunksSent,
            ...(this.dryRun ? { dryRun: true } : {}),
          });
          continue;
        }
        if (chosenPlan) {
          await this.executePlan(chosenPlan);
          continue;
        }
        if (earliestWait !== undefined && earliestWait > 0) {
          await this.clock.sleep(earliestWait);
          continue;
        }
        break;
      }
    } finally {
      this.pumping = false;
      if (this.pendingKick) {
        this.pendingKick = false;
        this.kick();
      }
    }
  }

  private cadenceWait(now: number): number {
    if (this.lastEditAt === undefined) return 0;
    return Math.max(0, this.lastEditAt + this.config.streaming.cadenceMs - now);
  }

  private finishSession(session: SessionState, result: RenderResult): void {
    if (session.resolved) return;
    session.resolved = true;
    this.sessions.delete(session.id);
    session.resolve(result);
  }

  private failSession(session: SessionState, failed: string): void {
    this.finishSession(session, {
      ...(session.entryId !== undefined ? { entryId: session.entryId } : {}),
      chunks: session.chunksSent,
      failed,
    });
  }

  private planSession(session: SessionState, now: number): PlanOutcome {
    const maxBytes = this.port.maxTextBytes;
    const maxLines = this.port.lineLimit;
    const target = session.target;
    const editable = targetIsEditable(target);

    if (!editable) {
      if (!session.final) return {};
      const formatted = formatWiredMarkdown(session.buffer, { partial: false });
      if (target.kind === "news") {
        const text = truncatePlainText(formatted.text, maxBytes, maxLines, "\n… [truncated]");
        if (!text) return { done: true };
        return { plan: { kind: "noneditable", session, chunks: [{ text, ranges: [] }] } };
      }
      const chunks = splitFormatted(formatted, maxBytes, maxLines);
      if (chunks.length === 0) return { done: true };
      return { plan: { kind: "noneditable", session, chunks } };
    }

    if (!session.sentInitial) {
      if (!session.final && session.buffer.length === 0) return {};
      const formatted = formatWiredMarkdown(session.buffer, { partial: !session.final });
      if (!formatted.text) {
        if (session.final) return { done: true };
        return {};
      }
      const chunks = splitFormatted(formatted, maxBytes, maxLines);
      if (chunks.length === 0) {
        if (session.final) return { done: true };
        return {};
      }
      if (target.kind === "board") {
        const wait = this.budgets.write.waitMs(now);
        if (wait > 0) return { waitMs: wait };
      }
      const continuation = session.final ? chunks.slice(1) : [];
      return { plan: { kind: "initial", session, chunk: chunks[0], continuation } };
    }

    if (session.continuationChunks !== undefined) {
      if (session.continuationChunks.length === 0) {
        return session.final ? { done: true } : {};
      }
      if (target.kind === "board") {
        const wait = this.budgets.write.waitMs(now);
        if (wait > 0) return { waitMs: wait };
      }
      return { plan: { kind: "continuation", session, chunk: session.continuationChunks[0] } };
    }

    if (session.editClosed) {
      if (!session.final) return {};
      if (!session.continuationComputed) {
        const formatted = formatWiredMarkdown(session.buffer, { partial: false });
        let remainder = formatted;
        if (session.lastSentText && formatted.text.startsWith(session.lastSentText)) {
          remainder = sliceFormatted(formatted, Buffer.byteLength(session.lastSentText, "utf8"));
        }
        session.continuationChunks = splitFormatted(remainder, maxBytes, maxLines);
        session.continuationComputed = true;
      }
      if (session.continuationChunks === undefined || session.continuationChunks.length === 0) {
        return { done: true };
      }
      if (target.kind === "board") {
        const wait = this.budgets.write.waitMs(now);
        if (wait > 0) return { waitMs: wait };
      }
      return { plan: { kind: "continuation", session, chunk: session.continuationChunks[0] } };
    }

    const formatted = formatWiredMarkdown(session.buffer, { partial: !session.final });
    if (!formatted.text) {
      return session.final ? { done: true } : {};
    }
    const chunks = splitFormatted(formatted, maxBytes, maxLines);
    if (chunks.length === 0) return session.final ? { done: true } : {};
    const firstChunk = chunks[0];

    if (session.final && firstChunk.text === session.lastSentText) {
      const remaining = chunks.slice(1);
      if (remaining.length === 0) return { done: true };
      return { plan: { kind: "queue-continuations", session, chunks: remaining } };
    }
    if (!session.final && firstChunk.text === session.lastSentText) return {};

    const wait = Math.max(this.cadenceWait(now), this.budgets.edit.waitMs(now));
    if (wait > 0) return { waitMs: wait };
    return {
      plan: {
        kind: "edit",
        session,
        chunk: firstChunk,
        remaining: session.final ? chunks.slice(1) : [],
      },
    };
  }

  private buildAttributes(session: SessionState, chunk: FormattedText, initial: boolean): OutgoingAttribute[] {
    const attributes: OutgoingAttribute[] = [];
    if (chunk.style && this.port.canStyle && session.target.kind !== "news") {
      attributes.push(["style", chunk.style]);
    }
    if (initial && this.port.canReply) {
      const target = session.target;
      if ((target.kind === "chat" && target.editable) || target.kind === "board") {
        if (target.replyEntryId) attributes.push(["reply", target.replyEntryId]);
      }
    }
    return attributes;
  }

  private async executePlan(plan: Plan): Promise<void> {
    switch (plan.kind) {
      case "initial":
        await this.executeInitial(plan);
        return;
      case "edit":
        await this.executeEdit(plan);
        return;
      case "continuation":
        await this.executeContinuation(plan);
        return;
      case "noneditable":
        await this.executeNonEditable(plan);
        return;
      case "queue-continuations":
        plan.session.continuationChunks = plan.chunks;
        plan.session.continuationComputed = true;
        return;
    }
  }

  private async executeInitial(plan: Extract<Plan, { kind: "initial" }>): Promise<void> {
    const { session, chunk } = plan;
    const target = session.target;
    const attributes = this.buildAttributes(session, chunk, true);
    const conversation = targetConversation(target);
    let id: string | undefined;
    try {
      if (this.dryRun) {
        this.logger.info("dry-run would send initial entry", {
          target: target.kind,
          conversation,
          bytes: Buffer.byteLength(chunk.text, "utf8"),
          styled: chunk.style !== undefined,
        });
        id = `dry-run-${session.id}`;
      } else if (target.kind === "chat") {
        const result = await this.port.sendChat(target.chatId, chunk.text, attributes);
        id = result.id;
      } else if (target.kind === "board") {
        const now = this.clock.now();
        if (!this.budgets.write.take(now)) return;
        const result = await this.port.writeBoard(target.conversation, chunk.text, attributes);
        id = result.id;
      } else {
        throw new WiredError("INVALID_TARGET", `Initial entry not supported for ${target.kind}`);
      }
    } catch (error) {
      this.logger.warn("initial send failed", { target: target.kind, conversation, code: errorCode(error) });
      this.failSession(session, `send_failed:${String(errorCode(error) ?? "unknown")}`);
      return;
    }
    session.sentInitial = true;
    session.lastSentText = chunk.text;
    session.chunksSent++;
    this.lastEditAt = this.clock.now();
    if (id !== undefined) {
      session.entryId = id;
      if (!this.dryRun) {
        this.state.addOwnEntry(id, conversation, "sent");
        this.state.setLastEntryId(conversation, id);
      }
    } else if (!this.dryRun) {
      session.editClosed = true;
      session.continuationComputed = false;
    }
    if (plan.continuation.length > 0) {
      session.continuationChunks = plan.continuation;
      session.continuationComputed = true;
    }
  }

  private async executeEdit(plan: Extract<Plan, { kind: "edit" }>): Promise<void> {
    const { session, chunk } = plan;
    const target = session.target;
    const conversation = targetConversation(target);
    const attributes = this.buildAttributes(session, chunk, false);
    const now = this.clock.now();
    if (!this.budgets.edit.take(now)) return;
    this.lastEditAt = now;
    if (this.dryRun) {
      this.logger.info("dry-run would edit entry", {
        target: target.kind,
        conversation,
        bytes: Buffer.byteLength(chunk.text, "utf8"),
      });
      session.lastSentText = chunk.text;
      session.chunksSent++;
      if (plan.remaining.length > 0) {
        session.continuationChunks = plan.remaining;
        session.continuationComputed = true;
      }
      return;
    }
    if (!session.entryId) {
      session.editClosed = true;
      return;
    }
    try {
      await this.port.editEntry(session.entryId, chunk.text, attributes);
      session.lastSentText = chunk.text;
      session.chunksSent++;
      session.retry541 = 0;
      this.state.addOwnEntry(session.entryId, conversation, "edited");
      if (plan.remaining.length > 0) {
        session.continuationChunks = plan.remaining;
        session.continuationComputed = true;
      }
    } catch (error) {
      await this.handleEditFailure(session, chunk.text, error);
    }
  }

  private async handleEditFailure(session: SessionState, expectedText: string, error: unknown): Promise<void> {
    const code = errorCode(error);
    const conversation = targetConversation(session.target);
    if (code === 541) {
      const retry = retrySeconds(error);
      if (retry === undefined) {
        session.editClosed = true;
        session.continuationComputed = false;
        session.continuationChunks = undefined;
        this.logger.warn("edit refused without retry; continuing as new entry", { conversation });
        return;
      }
      if (session.retry541 < 1) {
        session.retry541++;
        this.logger.warn("edit rate limited; waiting before retry", { conversation, retry });
        await this.clock.sleep((retry + 1) * 1000);
        return;
      }
      this.failSession(session, "rate_limited");
      return;
    }
    if (code === 546) {
      session.editClosed = true;
      session.continuationComputed = false;
      session.continuationChunks = undefined;
      this.logger.warn("edit window expired; continuing as new entry", { conversation });
      return;
    }
    if (code === "OUTCOME_UNKNOWN") {
      const applied = await this.reconcileEdit(session, expectedText);
      if (applied) {
        session.lastSentText = expectedText;
        session.chunksSent++;
        if (session.entryId) this.state.addOwnEntry(session.entryId, conversation, "edited");
        return;
      }
      this.failSession(session, "outcome_unknown");
      return;
    }
    this.logger.warn("edit failed", { conversation, code: String(code ?? "unknown") });
    this.failSession(session, `edit_failed:${String(code ?? "unknown")}`);
  }

  private async reconcileEdit(session: SessionState, expectedText: string): Promise<boolean> {
    if (!session.entryId) return false;
    const conversation = targetConversation(session.target);
    try {
      await this.budgets.entries.acquire();
      const entries = await this.port.entries(conversation, { limit: 200 });
      return entries.some((entry) => entry.id === session.entryId && entry.text === expectedText);
    } catch (error) {
      this.logger.warn("edit reconciliation failed", { conversation, code: errorCode(error) });
      return false;
    }
  }

  private async executeContinuation(plan: Extract<Plan, { kind: "continuation" }>): Promise<void> {
    const { session, chunk } = plan;
    const target = session.target;
    const attributes = this.buildAttributes(session, chunk, false);
    const conversation = targetConversation(target);
    let id: string | undefined;
    try {
      if (this.dryRun) {
        this.logger.info("dry-run would send continuation entry", {
          target: target.kind,
          conversation,
          bytes: Buffer.byteLength(chunk.text, "utf8"),
        });
      } else if (target.kind === "chat") {
        const result = await this.port.sendChat(target.chatId, chunk.text, attributes);
        id = result.id;
      } else if (target.kind === "board") {
        const now = this.clock.now();
        if (!this.budgets.write.take(now)) return;
        const result = await this.port.writeBoard(target.conversation, chunk.text, attributes);
        id = result.id;
      }
    } catch (error) {
      this.logger.warn("continuation send failed", { target: target.kind, conversation, code: errorCode(error) });
      this.failSession(session, `continuation_failed:${String(errorCode(error) ?? "unknown")}`);
      return;
    }
    session.continuationChunks?.shift();
    session.chunksSent++;
    if (id !== undefined && !this.dryRun) {
      this.state.addOwnEntry(id, conversation, "continuation");
    }
  }

  private async executeNonEditable(plan: Extract<Plan, { kind: "noneditable" }>): Promise<void> {
    const { session, chunks } = plan;
    const target = session.target;
    const conversation = targetConversation(target);
    try {
      for (const chunk of chunks) {
        if (this.dryRun) {
          this.logger.info("dry-run would send non-editable message", {
            target: target.kind,
            conversation,
            bytes: Buffer.byteLength(chunk.text, "utf8"),
          });
          continue;
        }
        const attributes = this.buildAttributes(session, chunk, false);
        if (target.kind === "dm") {
          await this.port.sendPrivate(target.userId, chunk.text, attributes);
        } else if (target.kind === "chat") {
          await this.port.sendChat(target.chatId, chunk.text, attributes);
        } else if (target.kind === "news") {
          await this.port.postNews(chunk.text);
          this.onNewsPosted?.(chunk.text);
        }
        session.chunksSent++;
      }
      session.chunksSent = Math.max(session.chunksSent, chunks.length);
      this.finishSession(session, {
        chunks: session.chunksSent,
        ...(this.dryRun ? { dryRun: true } : {}),
      });
    } catch (error) {
      this.logger.warn("non-editable send failed", { target: target.kind, conversation, code: errorCode(error) });
      this.failSession(session, `send_failed:${String(errorCode(error) ?? "unknown")}`);
    }
  }
}
