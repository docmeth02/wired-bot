import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { WiredError, type HubEvent, type WiredClient } from "@wired/client";
import type { BotBudgets } from "./budget.ts";
import type { BotConfig } from "./config.ts";
import { LlmClient } from "./llm.ts";
import type { Logger } from "./log.ts";
import type {
  BotPlugin,
  PluginActions,
  PluginCommandHandler,
  PluginCommandInfo,
  PluginCommandInvocation,
  PluginCommandOptions,
  PluginConnectionEvent,
  PluginConnectionHandler,
  PluginContext,
  PluginEntryRemovedEvent,
  PluginEntryRemovedHandler,
  PluginMessageEvent,
  PluginMessageHandler,
  PluginMessageObserver,
  PluginMode,
  PluginRawHandler,
  PluginSummary,
} from "./plugin.ts";
import type { PluginFormattedMarkdown } from "./plugin.ts";
import { createPluginActions, runWithPluginSignal } from "./plugin-actions.ts";
import {
  createPluginLlm,
  type PluginLlmBackend,
  type PluginLlmDefaults,
  type PluginLlmHandle,
} from "./plugin-llm.ts";
import { formatWiredMarkdown, sanitizeWiredText } from "./style-adapter.ts";

export interface PluginHostOptions {
  config: BotConfig;
  mode: PluginMode;
  client: WiredClient;
  budgets: BotBudgets;
  logger: Logger;
  /** Effective plugin list after runtime overrides; defaults to config.plugins.enabled. */
  enabled?: string[];
  /** Configured bot LLM backend; defaults to a new LlmClient using the same config. */
  llm?: PluginLlmBackend;
  /** Current effective chat model defaults for plugin calls. */
  llmDefaults?: () => PluginLlmDefaults;
}

export interface PluginCandidate {
  name: string;
  source: string;
  builtin: boolean;
}

export interface DiscoveredPlugin {
  name: string;
  source?: string;
  builtin?: boolean;
  valid: boolean;
  error?: string;
  version?: string;
  description?: string;
}

export interface PluginCatalogEntry extends DiscoveredPlugin {
  enabled: boolean;
  loaded: boolean;
  commands: PluginCommandInfo[];
  handlers?: {
    message: number;
    entryRemoved: number;
    connection: number;
    raw: number;
  };
}

interface PluginMetadata {
  version?: string;
  description?: string;
}

export interface LoadedPluginDefinition {
  plugin: BotPlugin;
  metadata: PluginMetadata;
  source: string;
  builtin: boolean;
}

interface LoadedPlugin {
  plugin: BotPlugin;
  name: string;
  version?: string;
  description?: string;
  source: string;
  builtin: boolean;
  actions: PluginActions;
  llm: PluginLlmHandle;
  messageHandlers: PluginMessageHandler[];
  messageObservers: PluginMessageObserver[];
  entryRemovedHandlers: PluginEntryRemovedHandler[];
  connectionHandlers: PluginConnectionHandler[];
  rawHandlers: PluginRawHandler[];
  disposeHandlers: Array<() => void | Promise<void>>;
}

interface RegisteredCommand {
  name: string;
  plugin: LoadedPlugin;
  handler: PluginCommandHandler;
  adminOnly: boolean;
  description?: string;
}

const PLUGIN_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const COMMAND_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatPluginMarkdown(text: string): PluginFormattedMarkdown {
  const safe = sanitizeWiredText(text);
  try {
    const formatted = formatWiredMarkdown(safe);
    if (formatted.style) {
      return { text: formatted.text, attributes: [["style", formatted.style]] };
    }
    // If Wired styling was dropped (for example, the style attribute got too
    // large), keep the raw Markdown so links and URLs are not silently lost.
    return { text: formatted.text === safe ? formatted.text : safe, attributes: [] };
  } catch {
    return { text: safe, attributes: [] };
  }
}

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
  if (plugin.version !== undefined && typeof plugin.version !== "string") {
    throw new WiredError("CONFIG_ERROR", `Plugin ${expectedName} (${source}) version must be a string`);
  }
  if (plugin.description !== undefined && typeof plugin.description !== "string") {
    throw new WiredError("CONFIG_ERROR", `Plugin ${expectedName} (${source}) description must be a string`);
  }
  if (plugin.dispose !== undefined && typeof plugin.dispose !== "function") {
    throw new WiredError("CONFIG_ERROR", `Plugin ${expectedName} dispose must be a function`);
  }
  return plugin as BotPlugin;
}

function scanPluginDirectory(dir: string): Map<string, string> {
  const found = new Map<string, string>();
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return found;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!/\.(?:ts|js)$/i.test(entry.name) || /\.d\.ts$/i.test(entry.name)) continue;
    const name = entry.name.replace(/\.(?:ts|js)$/i, "");
    if (!PLUGIN_NAME.test(name)) continue;
    if (!found.has(name) || entry.name.endsWith(".ts")) {
      found.set(name, path.join(dir, entry.name));
    }
  }
  return found;
}

export async function discoverPluginCandidates(config: BotConfig): Promise<PluginCandidate[]> {
  const candidates = new Map<string, PluginCandidate>();
  const builtinDir = path.resolve(import.meta.dir, "plugins");
  for (const [name, source] of scanPluginDirectory(builtinDir)) {
    candidates.set(name, { name, source, builtin: true });
  }
  for (const [name, source] of scanPluginDirectory(config.plugins.dir)) {
    candidates.set(name, { name, source, builtin: false });
  }
  return [...candidates.values()].sort((left, right) => left.name.localeCompare(right.name));
}

function resolvePluginCandidate(name: string, config: BotConfig): PluginCandidate | undefined {
  const externalBase = path.join(config.plugins.dir, name);
  for (const extension of [".ts", ".js"]) {
    const source = `${externalBase}${extension}`;
    if (existsSync(source)) return { name, source, builtin: false };
  }
  const builtin = path.join(path.resolve(import.meta.dir, "plugins"), `${name}.ts`);
  if (existsSync(builtin)) return { name, source: builtin, builtin: true };
  return undefined;
}

function readPluginManifest(source: string, expectedName: string): PluginMetadata {
  const manifestPath = source.replace(/\.(?:ts|js)$/i, ".json");
  if (manifestPath === source || !existsSync(manifestPath)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new WiredError("CONFIG_ERROR", `Plugin manifest ${manifestPath} is not valid JSON: ${errorMessage(error)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new WiredError("CONFIG_ERROR", `Plugin manifest ${manifestPath} must be a JSON object`);
  }
  const manifest = parsed as Record<string, unknown>;
  if (manifest.name !== undefined) {
    if (typeof manifest.name !== "string" || manifest.name !== expectedName) {
      throw new WiredError(
        "CONFIG_ERROR",
        `Plugin manifest ${manifestPath} name must match "${expectedName}"`,
      );
    }
  }
  for (const field of ["version", "description"] as const) {
    if (manifest[field] !== undefined && typeof manifest[field] !== "string") {
      throw new WiredError("CONFIG_ERROR", `Plugin manifest ${manifestPath} ${field} must be a string`);
    }
  }
  return {
    ...(typeof manifest.version === "string" ? { version: manifest.version } : {}),
    ...(typeof manifest.description === "string" ? { description: manifest.description } : {}),
  };
}

async function loadDefinitionFromCandidate(candidate: PluginCandidate): Promise<LoadedPluginDefinition> {
  let module: Record<string, unknown>;
  try {
    // Dynamic import is required here: plugin modules are selected at runtime from BOT_PLUGINS.
    module = (await import(pathToFileURL(candidate.source).href)) as Record<string, unknown>;
  } catch (error) {
    throw new WiredError(
      "CONFIG_ERROR",
      `Failed to import plugin ${candidate.name} from ${candidate.source}: ${errorMessage(error)}`,
      { cause: error },
    );
  }
  const plugin = validatePlugin(module.default ?? module.plugin, candidate.name, candidate.source);
  const manifest = readPluginManifest(candidate.source, candidate.name);
  return {
    plugin,
    metadata: {
      ...(plugin.version !== undefined ? { version: plugin.version } : {}),
      ...(plugin.description !== undefined ? { description: plugin.description } : {}),
      ...manifest,
    },
    source: candidate.source,
    builtin: candidate.builtin,
  };
}

export async function discoverPlugins(config: BotConfig): Promise<DiscoveredPlugin[]> {
  const results: DiscoveredPlugin[] = [];
  for (const candidate of await discoverPluginCandidates(config)) {
    try {
      const loaded = await loadDefinitionFromCandidate(candidate);
      results.push({
        name: candidate.name,
        source: candidate.source,
        builtin: candidate.builtin,
        valid: true,
        ...(loaded.metadata.version !== undefined ? { version: loaded.metadata.version } : {}),
        ...(loaded.metadata.description !== undefined ? { description: loaded.metadata.description } : {}),
      });
    } catch (error) {
      results.push({
        name: candidate.name,
        source: candidate.source,
        builtin: candidate.builtin,
        valid: false,
        error: errorMessage(error),
      });
    }
  }
  return results;
}

export async function loadPluginDefinition(name: string, config: BotConfig): Promise<LoadedPluginDefinition> {
  const normalized = name.trim().toLowerCase();
  if (!PLUGIN_NAME.test(normalized)) {
    throw new WiredError("CONFIG_ERROR", `Invalid plugin name: ${name}`);
  }
  const candidate = resolvePluginCandidate(normalized, config);
  if (!candidate) {
    const externalBase = path.join(config.plugins.dir, normalized);
    const builtin = path.join(path.resolve(import.meta.dir, "plugins"), `${normalized}.ts`);
    throw new WiredError(
      "CONFIG_ERROR",
      `Plugin "${normalized}" not found (looked for ${externalBase}.ts|js and built-in ${builtin})`,
    );
  }
  return loadDefinitionFromCandidate(candidate);
}

export class PluginHost {
  private readonly config: BotConfig;
  private readonly mode: PluginMode;
  private readonly client: WiredClient;
  private readonly budgets: BotBudgets;
  private readonly logger: Logger;
  private readonly llm: PluginLlmBackend;
  private readonly llmDefaults?: () => PluginLlmDefaults;
  private readonly enabledNames: string[];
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
    this.llm = options.llm ?? new LlmClient(this.config, this.logger);
    this.llmDefaults = options.llmDefaults;
    this.enabledNames = options.enabled ?? options.config.plugins.enabled;
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      for (const name of this.enabledNames) {
        const definition = await loadPluginDefinition(name, this.config);
        const plugin = definition.plugin;
        if (this.plugins.some((loaded) => loaded.name === plugin.name)) {
          throw new WiredError("CONFIG_ERROR", `Duplicate plugin name: ${plugin.name}`);
        }
        const dataDir = path.join(this.config.dataDir, "plugins", plugin.name);
        mkdirSync(dataDir, { recursive: true });
        const pluginLogger = scopedLogger(this.logger, plugin.name);
        const llm = createPluginLlm({
          name: plugin.name,
          mode: this.mode,
          config: this.config,
          llm: this.llm,
          logger: pluginLogger,
          ...(this.llmDefaults ? { defaults: this.llmDefaults } : {}),
        });
        const loaded: LoadedPlugin = {
          plugin,
          name: plugin.name,
          ...(definition.metadata.version !== undefined ? { version: definition.metadata.version } : {}),
          ...(definition.metadata.description !== undefined ? { description: definition.metadata.description } : {}),
          source: definition.source,
          builtin: definition.builtin,
          actions: createPluginActions({
            name: plugin.name,
            mode: this.mode,
            config: this.config,
            client: this.client,
            budgets: this.budgets,
            logger: this.logger,
          }),
          llm,
          messageHandlers: [],
          messageObservers: [],
          entryRemovedHandlers: [],
          connectionHandlers: [],
          rawHandlers: [],
          disposeHandlers: [],
        };
        const context = this.createContext(loaded, dataDir, pluginLogger);
        try {
          await this.runWithTimeout(name, "setup", () => plugin.setup(context));
        } catch (error) {
          throw new WiredError(
            "CONFIG_ERROR",
            `Plugin ${name} setup failed: ${errorMessage(error)}`,
            { cause: error },
          );
        }
        this.plugins.push(loaded);
        this.logger.info("plugin loaded", {
          plugin: plugin.name,
          ...(loaded.version !== undefined ? { version: loaded.version } : {}),
        });
      }
    } catch (error) {
      await this.dispose();
      throw error;
    }
  }

  private createContext(loaded: LoadedPlugin, dataDir: string, pluginLogger: Logger): PluginContext {
    const context: PluginContext = {
      name: loaded.name,
      logger: pluginLogger,
      client: this.client,
      mode: this.mode,
      dataDir,
      commandPrefix: this.config.plugins.commandPrefix,
      actions: loaded.actions,
      llm: loaded.llm,
      isAdmin: (sender) => this.isAdminSender(sender),
      formatMarkdown: (text) => formatPluginMarkdown(text),
      listCommands: () => this.listCommands(),
      listPlugins: () => this.listPlugins(),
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
      onDispose: (handler) => {
        if (this.disposed) throw new WiredError("PLUGIN_DISPOSED", `Plugin ${loaded.name} registered cleanup after dispose`);
        if (typeof handler !== "function") {
          throw new WiredError("CONFIG_ERROR", `Plugin ${loaded.name} passed a non-function dispose handler`);
        }
        loaded.disposeHandlers.push(handler);
      },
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
          ...(commandOptions?.description !== undefined ? { description: commandOptions.description } : {}),
        });
      },
      observe: ((kind: string, handler: unknown) => {
        if (this.disposed) throw new WiredError("PLUGIN_DISPOSED", `Plugin ${loaded.name} registered an observer after dispose`);
        if (typeof handler !== "function") {
          throw new WiredError("CONFIG_ERROR", `Plugin ${loaded.name} passed a non-function ${kind} observer`);
        }
        if (kind === "message") {
          loaded.messageObservers.push(handler as PluginMessageObserver);
        } else {
          throw new WiredError("CONFIG_ERROR", `Plugin ${loaded.name} registered unknown observe kind: ${kind}`);
        }
      }) as PluginContext["observe"],
    };
    return context;
  }

  private isAdminSender(sender: { admin?: boolean; login?: string }): boolean {
    return sender.admin === true && sender.login !== undefined && this.config.admin.allowlist.has(sender.login.toLowerCase());
  }

  listCommands(): PluginCommandInfo[] {
    return [...this.commands.values()]
      .map((command) => ({
        name: command.name,
        plugin: command.plugin.name,
        adminOnly: command.adminOnly,
        ...(command.description !== undefined ? { description: command.description } : {}),
      }))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  listPlugins(): PluginSummary[] {
    return [...this.plugins]
      .map((loaded) => this.summary(loaded))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  private summary(loaded: LoadedPlugin): PluginSummary {
    return {
      name: loaded.name,
      ...(loaded.version !== undefined ? { version: loaded.version } : {}),
      ...(loaded.description !== undefined ? { description: loaded.description } : {}),
      source: loaded.source,
      builtin: loaded.builtin,
      commands: this.listCommands().filter((command) => command.plugin === loaded.name),
    };
  }

  async getCatalog(configured: string[] = this.enabledNames): Promise<PluginCatalogEntry[]> {
    const discovered = await discoverPlugins(this.config);
    const byName = new Map(discovered.map((entry) => [entry.name, entry]));
    for (const name of configured) {
      if (!byName.has(name)) {
        byName.set(name, {
          name,
          valid: false,
          error: "plugin not found in built-in or external plugin directories",
        });
      }
    }
    const enabledSet = new Set(configured);
    return [...byName.values()]
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((entry) => {
        const loaded = this.plugins.find((plugin) => plugin.name === entry.name);
        return {
          ...entry,
          enabled: enabledSet.has(entry.name),
          loaded: loaded !== undefined,
          commands: loaded ? this.listCommands().filter((command) => command.plugin === entry.name) : [],
          ...(loaded
            ? {
                handlers: {
                  message: loaded.messageHandlers.length,
                  entryRemoved: loaded.entryRemovedHandlers.length,
                  connection: loaded.connectionHandlers.length,
                  raw: loaded.rawHandlers.length,
                },
              }
            : {}),
        };
      });
  }

  async dispatchMessage(event: PluginMessageEvent): Promise<boolean> {
    if (this.disposed) return false;
    const invocation = parseCommand(event.text, this.config.plugins.commandPrefix);
    if (invocation) {
      const command = this.commands.get(invocation.name);
      if (command) {
        if (command.adminOnly && !this.isAdminSender(event.sender)) {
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
      for (const observer of plugin.messageObservers) {
        await this.runHandler(plugin.name, "observe:message", () => observer(event));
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
      loaded.llm.dispose();
      if (loaded.plugin.dispose) {
        try {
          await this.runWithTimeout(loaded.name, "dispose", () => loaded.plugin.dispose!());
        } catch (error) {
          this.logger.warn("plugin dispose failed", {
            plugin: loaded.name,
            code: error instanceof WiredError ? error.code : undefined,
            error: errorMessage(error),
          });
        }
      }
      for (const handler of [...loaded.disposeHandlers].reverse()) {
        try {
          await this.runWithTimeout(loaded.name, "dispose", () => handler());
        } catch (error) {
          this.logger.warn("plugin dispose failed", {
            plugin: loaded.name,
            code: error instanceof WiredError ? error.code : undefined,
            error: errorMessage(error),
          });
        }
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
    if (event.source === "news") return;
    try {
      await this.runWithTimeout(plugin.name, "command-notice", () => plugin.actions.reply(event, message));
    } catch (error) {
      this.logger.debug("plugin command notice failed", {
        plugin: plugin.name,
        error: errorMessage(error),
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
        error: errorMessage(error),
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
