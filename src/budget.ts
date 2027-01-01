import type { BotConfig } from "./config.ts";

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, Math.max(0, ms));
    return promise;
  },
};

export class WindowBudget {
  private readonly stamps: number[] = [];
  readonly limit: number;
  readonly windowMs: number;
  readonly clock: Clock;

  constructor(limit: number, windowMs: number, clock: Clock = systemClock) {
    this.limit = Math.max(1, Math.floor(limit));
    this.windowMs = Math.max(1, Math.floor(windowMs));
    this.clock = clock;
  }

  private prune(now: number): void {
    while (this.stamps.length > 0 && this.stamps[0] <= now - this.windowMs) {
      this.stamps.shift();
    }
  }

  waitMs(now: number = this.clock.now()): number {
    this.prune(now);
    if (this.stamps.length < this.limit) return 0;
    return Math.max(0, this.stamps[0] + this.windowMs - now);
  }

  take(now: number = this.clock.now()): boolean {
    this.prune(now);
    if (this.stamps.length >= this.limit) return false;
    this.stamps.push(now);
    return true;
  }

  async acquire(signal?: AbortSignal): Promise<void> {
    for (;;) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("Budget wait aborted");
      }
      const now = this.clock.now();
      const wait = this.waitMs(now);
      if (wait <= 0 && this.take(now)) return;
      await sleepWithSignal(this.clock, wait > 0 ? wait : 1, signal);
    }
  }

  reset(): void {
    this.stamps.length = 0;
  }
}

function sleepWithSignal(clock: Clock, ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return clock.sleep(ms);
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Budget wait aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    clock.sleep(ms).then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export interface BotBudgets {
  edit: WindowBudget;
  entries: WindowBudget;
  pluginEntries: WindowBudget;
  write: WindowBudget;
  reaction: WindowBudget;
}

export function createBudgets(config: BotConfig, clock: Clock = systemClock): BotBudgets {
  return {
    edit: new WindowBudget(config.streaming.editBudget, config.streaming.windowMs, clock),
    entries: new WindowBudget(config.streaming.entriesBudget, config.streaming.windowMs, clock),
    pluginEntries: new WindowBudget(config.plugins.entriesBudget, config.streaming.windowMs, clock),
    write: new WindowBudget(config.streaming.writeBudget, config.streaming.windowMs, clock),
    reaction: new WindowBudget(config.streaming.reactionBudget, config.streaming.windowMs, clock),
  };
}
