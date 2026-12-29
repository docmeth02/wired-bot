import { mkdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { WiredError, type HubEvent, type WiredClient } from "@wired/client";
import type { BotBudgets } from "./budget.ts";
import type { BotConfig } from "./config.ts";
import type { Logger } from "./log.ts";
import type {
  BotPlugin,
  PluginActions,
  PluginCommandHandler,
  PluginCommandInvocation,
  PluginCommandOptions,
  PluginConnectionEvent,
  PluginConnectionHandler,
  PluginContext,
  PluginEntryRemovedEvent,
  PluginEntryRemovedHandler,
  PluginMessageEvent,
  PluginMessageHandler,
  PluginMode,
  PluginRawHandler,
} from "./plugin.ts";
import { createPluginActions, runWithPluginSignal } from "./plugin-actions.ts";

export interface PluginHostOptions {
  config: BotConfig;
  mode: PluginMode;
  client: WiredClient;
  budgets: BotBudgets;
  logger: Logger;
}

interface LoadedPlugin {
  plugin: BotPlugin;
  name: string;
  actions?: PluginActions;
  messageHandlers: PluginMessageHandler[];
  entryRemovedHandlers: PluginEntryRemovedHandler[];
  connectionHandlers: PluginConnectionHandler[];
  rawHandlers: PluginRawHandler[];
}

interface RegisteredCommand {
  name: string;
  plugin: LoadedPlugin;
  handler: PluginCommandHandler;
  adminOnly: boolean;
}

const PLUGIN_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const COMMAND_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

function scopedLogger(logger: Logger, pluginName: string): Logger {
  const prefix = `[plugin:${pluginName}]`;
  return {
    debug: (message, meta) => logger.debug(`${prefix} ${message}`, meta),
    info: (message, meta) => logger.info(`${prefix} ${message}`, meta),
    warn: (message, meta) => logger.warn(`${prefix} ${message}`, meta),
    error: (message, meta) => logger.error(`${prefix} ${message}`, meta),
  };
}

function parseCommand(text: string, prefix: string): PluginCommandInvocation | undefined {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith(prefix)) return undefined;
  const rest = trimmed.slice(prefix.length);
  if (rest.length === 0) return undefined;
  const match = /^([a-zA-Z0-9_-]+)(?=$|\s)/.exec(rest);
  if (!match) return undefined;
  const name = (match[1] ?? "").toLowerCase();
  const args = rest.slice(match[0].length).trim();
  return { name, args, argv: args.length > 0 ? args.split(/\s+/) : [] };
}

function validatePlugin(value: unknown, expectedName: string, source: string): BotPlugin {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new WiredError("CONFIG_ERROR", `Plugin ${expectedName} (${source}) must export a plugin object`);
  }
  const plugin = value as Partial<BotPlugin>;
  if (typeof plugin.name !== "string" || !PLUGIN_NAME.test(plugin.name)) {
    throw new WiredError("CONFIG_ERROR", `Plugin ${expectedName} (${source}) has an invalid or missing name`);
  }
  if (plugin.name !== expectedName) {
    throw new WiredError(
      "CONFIG_ERROR",
      `Plugin file ${source} exports name "${plugin.name}" but was requested as "${expectedName}"`,
    );
  }
  if (typeof plugin.setup !== "function") {
    throw new WiredError("CONFIG_ERROR", `Plugin ${expectedName} (${source}) must have a setup(context) function`);
  }
  if (plugin.dispose !== undefined && typeof plugin.dispose !== "function") {
    throw new WiredError("CONFIG_ERROR", `Plugin ${expectedName} dispose must be a function`);
  }
  return plugin as BotPlugin;
}

export class PluginHost {
  private readonly config: BotConfig;
  private readonly mode: PluginMode;
  private readonly client: WiredClient;
  private readonly budgets: BotBudgets;
  private readonly logger: Logger;
  private readonly plugins: LoadedPlugin[] = [];
  private readonly commands = new Map<string, RegisteredCommand>();
  private loaded = false;
  private disposed = false;

  constructor(options: PluginHostOptions) {
    this.config = options.config;
    this.mode = options.mode;
    this.client = options.client;
    this.budgets = options.budgets;
    this.logger = options.logger;
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      for (const name of this.config.plugins.enabled) {
        const source = await this.resolvePluginPath(name);
        let module: Record<string, unknown>;
        try {
          // Dynamic import is required here: plugin modules are selected at runtime from BOT_PLUGINS.
          module = (await import(pathToFileURL(source).href)) as Record<string, unknown>;
        } catch (error) {
          throw new WiredError(
            "CONFIG_ERROR",
            `Failed to import plugin ${name} from ${source}: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          );
        }
        const plugin = validatePlugin(module.default ?? module.plugin, name, source);
        if (this.plugins.some((loaded) => loaded.name === plugin.name)) {
          throw new WiredError("CONFIG_ERROR", `Duplicate plugin name: ${plugin.name}`);
        }
        const dataDir = path.join(this.config.dataDir, "plugins", plugin.name);
        mkdirSync(dataDir, { recursive: true });
        const loaded: LoadedPlugin = {
          plugin,
          name: plugin.name,
          messageHandlers: [],
          entryRemovedHandlers: [],
          connectionHandlers: [],
          rawHandlers: [],
        };
        const context = this.createContext(loaded, dataDir);
        try {
          await this.runWithTimeout(name, "setup", () => plugin.setup(context));
        } catch (error) {
          throw new WiredError(
            "CONFIG_ERROR",
            `Plugin ${name} setup failed: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          );
        }
        this.plugins.push(loaded);
        this.logger.info("plugin loaded", {
          plugin: plugin.name,
          ...(plugin.version !== undefined ? { version: plugin.version } : {}),
        });
      }
    } catch (error) {
      await this.dispose();
      throw error;
    }
  }

  private async resolvePluginPath(name: string): Promise<string> {
    const builtinDir = path.resolve(import.meta.dir, "plugins");
    const builtin = path.join(builtinDir, `${name}.ts`);
    const externalBase = path.join(this.config.plugins.dir, name);
    // Local/external plugins win over built-ins, so a deployment can override echo or any bundled plugin.
    const candidates = [`${externalBase}.ts`, `${externalBase}.js`, builtin];
    for (const candidate of candidates) {
      if (await Bun.file(candidate).exists()) return candidate;
    }
    throw new WiredError(
      "CONFIG_ERROR",
      `Plugin "${name}" not found (looked for ${externalBase}.ts|js and built-in ${builtin})`,
    );
  }

  private createContext(loaded: LoadedPlugin, dataDir: string): PluginContext {
    const pluginLogger = scopedLogger(this.logger, loaded.name);
    const actions = createPluginActions({
      name: loaded.name,
      mode: this.mode,
      config: this.config,
      client: this.client,
      budgets: this.budgets,
      logger: this.logger,
    });
    loaded.actions = actions;
    const context: PluginContext = {
      name: loaded.name,
      logger: pluginLogger,
      client: this.client,
      mode: this.mode,
      dataDir,
      actions,
      isAdmin: (sender) => {
        if (sender.admin !== true || !sender.login) return false;
        return this.config.admin.allowlist.has(sender.login.toLowerCase());
      },
      on: ((kind: string, handler: unknown) => {
        if (this.disposed) throw new WiredError("PLUGIN_DISPOSED", `Plugin ${loaded.name} registered a handler after dispose`);
        if (typeof handler !== "function") {
          throw new WiredError("CONFIG_ERROR", `Plugin ${loaded.name} passed a non-function ${kind} handler`);
        }
        if (kind === "message") {
          loaded.messageHandlers.push(handler as PluginMessageHandler);
        } else if (kind === "entryRemoved") {
          loaded.entryRemovedHandlers.push(handler as PluginEntryRemovedHandler);
        } else if (kind === "connection") {
          loaded.connectionHandlers.push(handler as PluginConnectionHandler);
        } else if (kind === "raw") {
          loaded.rawHandlers.push(handler as PluginRawHandler);
        } else {
          throw new WiredError("CONFIG_ERROR", `Plugin ${loaded.name} registered unknown event kind: ${kind}`);
        }
      }) as PluginContext["on"],
      command: (commandName, handler, commandOptions?: PluginCommandOptions) => {
        if (this.disposed) throw new WiredError("PLUGIN_DISPOSED", `Plugin ${loaded.name} registered a command after dispose`);
        const normalized = commandName.trim().toLowerCase();
        if (!COMMAND_NAME.test(normalized)) {
          throw new WiredError("CONFIG_ERROR", `Plugin ${loaded.name} registered invalid command name: ${commandName}`);
        }
        if (this.commands.has(normalized)) {
          throw new WiredError(
            "CONFIG_ERROR",
            `Plugin ${loaded.name} registered duplicate command "${normalized}" (already registered by ${this.commands.get(normalized)?.plugin.name})`,
          );
        }
        this.commands.set(normalized, {
          name: normalized,
          plugin: loaded,
          handler,
          adminOnly: commandOptions?.adminOnly === true,
        });
      },
    };
    return context;
  }

  async dispatchMessage(event: PluginMessageEvent): Promise<boolean> {
    if (this.disposed) return false;
    const invocation = parseCommand(event.text, this.config.plugins.commandPrefix);
    if (invocation) {
      const command = this.commands.get(invocation.name);
      if (command) {
        if (command.adminOnly && !event.sender.admin) {
          this.logger.debug("plugin command denied to non-admin", {
            plugin: command.plugin.name,
            command: invocation.name,
          });
          await this.notifyCommandFailure(command.plugin, event, "You do not have permission to use this command.");
          return true;
        }
        const outcome = await this.runHandlerOutcome(
          command.plugin.name,
          `command:${invocation.name}`,
          () => command.handler(invocation, event),
        );
        if (!outcome.ok) {
          await this.notifyCommandFailure(command.plugin, event, "Command failed. Check the bot logs for details.");
        }
        // A matched command is always consumed so it never falls through to the LLM.
        return true;
      }
    }
    for (const plugin of this.plugins) {
      for (const handler of plugin.messageHandlers) {
        const result = await this.runHandler(plugin.name, "message", () => handler(event));
        if (result === true) return true;
      }
    }
    return false;
  }

  async dispatchEntryRemoved(event: PluginEntryRemovedEvent): Promise<void> {
    if (this.disposed) return;
    for (const plugin of this.plugins) {
      for (const handler of plugin.entryRemovedHandlers) {
        await this.runHandler(plugin.name, "entryRemoved", () => handler(event));
      }
    }
  }

  async dispatchConnection(event: PluginConnectionEvent): Promise<void> {
    if (this.disposed) return;
    for (const plugin of this.plugins) {
      for (const handler of plugin.connectionHandlers) {
        await this.runHandler(plugin.name, "connection", () => handler(event));
      }
    }
  }

  async dispatchRaw(event: HubEvent): Promise<void> {
    if (this.disposed) return;
    for (const plugin of this.plugins) {
      for (const handler of plugin.rawHandlers) {
        await this.runHandler(plugin.name, "raw", () => handler(event));
      }
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const loaded of [...this.plugins].reverse()) {
      if (!loaded.plugin.dispose) continue;
      try {
        await this.runWithTimeout(loaded.name, "dispose", () => loaded.plugin.dispose!());
      } catch (error) {
        this.logger.warn("plugin dispose failed", {
          plugin: loaded.name,
          code: error instanceof WiredError ? error.code : undefined,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    this.plugins.length = 0;
    this.commands.clear();
  }

  private async notifyCommandFailure(
    plugin: LoadedPlugin,
    event: PluginMessageEvent,
    message: string,
  ): Promise<void> {
    if (event.source === "news" || !plugin.actions) return;
    try {
      await this.runWithTimeout(plugin.name, "command-notice", () => plugin.actions!.reply(event, message));
    } catch (error) {
      this.logger.debug("plugin command notice failed", {
        plugin: plugin.name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async runHandler<T>(
    pluginName: string,
    kind: string,
    invoke: () => T | Promise<T>,
  ): Promise<T | void> {
    const outcome = await this.runHandlerOutcome(pluginName, kind, invoke);
    return outcome.ok ? outcome.value : undefined;
  }

  private async runHandlerOutcome<T>(
    pluginName: string,
    kind: string,
    invoke: () => T | Promise<T>,
  ): Promise<{ ok: true; value: T | undefined } | { ok: false; error: unknown }> {
    try {
      const value = await this.runWithTimeout(pluginName, kind, invoke);
      return { ok: true, value };
    } catch (error) {
      this.logger.warn("plugin handler failed", {
        plugin: pluginName,
        handler: kind,
        code: error instanceof WiredError ? error.code : undefined,
        error: error instanceof Error ? error.message : String(error),
      });
      return { ok: false, error };
    }
  }

  private async runWithTimeout<T>(
    _pluginName: string,
    kind: string,
    invoke: () => T | Promise<T>,
  ): Promise<T> {
    const timeoutMs = this.config.plugins.timeoutMs;
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const work = Promise.resolve().then(() => runWithPluginSignal(controller.signal, invoke));
      if (timeoutMs <= 0) return await work;
      const timeoutError = new WiredError("PLUGIN_TIMEOUT", `Plugin ${kind} timed out after ${timeoutMs}ms`);
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          controller.abort(timeoutError);
          reject(timeoutError);
        }, timeoutMs);
      });
      // Prevent an unhandled rejection if the handler rejects after timeout.
      void work.catch(() => {});
      return (await Promise.race([work, timeoutPromise])) as T;
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  }
}
