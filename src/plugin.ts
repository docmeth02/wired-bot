import type {
  BoardInfo,
  HubEvent,
  OutgoingAttribute,
  PictureInfo,
  PictureReady,
  WiredClient,
} from "@wired/client";
import type { Logger } from "./log.ts";

export type PluginMode = "run" | "dry-run";
export type PluginMessageSource = "chat" | "dm" | "board" | "news";

export interface PluginSender {
  uid?: number;
  login?: string;
  nick: string;
  admin: boolean;
}

export interface PluginMessageEvent {
  source: PluginMessageSource;
  conversation: string;
  chatId?: number;
  userId?: number;
  entryId?: string;
  replyEntryId?: string;
  sender: PluginSender;
  text: string;
  isEdit: boolean;
  isAction?: boolean;
  time: string;
  pictures: PictureInfo[];
  raw: HubEvent;
}

export interface PluginEntryRemovedEvent {
  conversation: string;
  entryId: string;
  replies?: number;
  last?: string;
  raw: HubEvent;
}

export interface PluginConnectionEvent {
  state?: string;
  raw: HubEvent;
}

export interface PluginPictureUpload {
  name: string;
  data: Buffer;
}

export interface PluginSendOptions {
  pictures?: PluginPictureUpload[];
  replyEntryId?: string;
  kind?: "say" | "me";
  /** Extra Wired attributes for advanced features not covered by convenience options. */
  attributes?: OutgoingAttribute[];
}

export interface PluginSendResult {
  id?: string;
  pictureIds?: string[];
  dryRun?: boolean;
}

export interface PluginAttachedPicture {
  picture: string;
  type?: string;
  size: number;
  name?: string;
  width?: number;
  height?: number;
  dryRun?: boolean;
}

export interface PluginBoardCreateResult {
  id?: string;
  board?: BoardInfo;
  dryRun?: boolean;
}

export interface PluginBoardEditResult {
  board?: BoardInfo;
  dryRun?: boolean;
}

export interface PluginFormattedMarkdown {
  text: string;
  attributes: OutgoingAttribute[];
}

export interface PluginCommandInvocation {
  name: string;
  args: string;
  argv: string[];
}

export interface PluginCommandOptions {
  adminOnly?: boolean;
  description?: string;
}

export interface PluginCommandInfo {
  name: string;
  plugin: string;
  description?: string;
  adminOnly: boolean;
}

export interface PluginSummary {
  name: string;
  version?: string;
  description?: string;
  source: string;
  builtin: boolean;
  commands: PluginCommandInfo[];
}

export type PluginMessageHandler = (
  event: PluginMessageEvent,
) => boolean | void | Promise<boolean | void>;

export type PluginCommandHandler = (
  invocation: PluginCommandInvocation,
  event: PluginMessageEvent,
) => boolean | void | Promise<boolean | void>;

export type PluginEntryRemovedHandler = (
  event: PluginEntryRemovedEvent,
) => void | Promise<void>;

export type PluginConnectionHandler = (
  event: PluginConnectionEvent,
) => void | Promise<void>;

export type PluginRawHandler = (event: HubEvent) => void | Promise<void>;

export interface PluginActions {
  sendChat(chatId: number, text: string, options?: PluginSendOptions): Promise<PluginSendResult>;
  sendPrivate(userId: number, text: string, options?: PluginSendOptions): Promise<PluginSendResult>;
  writeBoard(conversation: string, text: string, options?: PluginSendOptions): Promise<PluginSendResult>;
  reply(event: PluginMessageEvent, text: string, options?: PluginSendOptions): Promise<PluginSendResult>;
  createBoard(name: string, attributes?: OutgoingAttribute[]): Promise<PluginBoardCreateResult>;
  editBoard(boardId: string, attributes?: OutgoingAttribute[]): Promise<PluginBoardEditResult>;
  editEntry(entryId: string, text: string, attributes?: OutgoingAttribute[]): Promise<void>;
  deleteEntry(entryId: string): Promise<void>;
  react(entryId: string, emoji: string): Promise<void>;
  uploadPicture(name: string, data: Buffer): Promise<PluginAttachedPicture>;
  downloadPicture(id: string): Promise<{ picture: PictureReady; bytes: Buffer }>;
}

export interface PluginContext {
  readonly name: string;
  readonly logger: Logger;
  /** Full @wired/client instance. Plugins are trusted local code; raw access can bypass action gates. */
  readonly client: WiredClient;
  readonly mode: PluginMode;
  /** Persistent plugin data directory: `<BOT_DATA_DIR>/plugins/<name>`. */
  readonly dataDir: string;
  readonly commandPrefix: string;
  readonly actions: PluginActions;
  isAdmin(sender: Pick<PluginSender, "admin" | "login">): boolean;
  /** Convert Markdown to Wired text plus validated Wired style attributes. Never throws on malformed input. */
  formatMarkdown(text: string): PluginFormattedMarkdown;
  listCommands(): PluginCommandInfo[];
  listPlugins(): PluginSummary[];
  on(kind: "message", handler: PluginMessageHandler): void;
  on(kind: "entryRemoved", handler: PluginEntryRemovedHandler): void;
  on(kind: "connection", handler: PluginConnectionHandler): void;
  on(kind: "raw", handler: PluginRawHandler): void;
  /** Register per-instance cleanup, run during shutdown before the plugin host finishes disposing. */
  onDispose(handler: () => void | Promise<void>): void;
  command(
    name: string,
    handler: PluginCommandHandler,
    options?: PluginCommandOptions,
  ): void;
}

export interface BotPlugin {
  name: string;
  version?: string;
  description?: string;
  setup(context: PluginContext): void | Promise<void>;
  dispose?(): void | Promise<void>;
}
