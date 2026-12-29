import type {
  BoardInfo,
  ChatInfo,
  EntryInfo,
  EventsOptions,
  EventsResult,
  NewsItem,
  OutgoingAttribute,
  UserInfo,
  WiredClient,
} from "@wired/client";

export interface RendererPort {
  readonly canStyle: boolean;
  readonly canReply: boolean;
  readonly canReact: boolean;
  readonly maxTextBytes: number;
  readonly lineLimit: number;
  sendChat(chatId: number, text: string, attributes: OutgoingAttribute[]): Promise<{ id?: string }>;
  sendPrivate(userId: number, text: string, attributes: OutgoingAttribute[]): Promise<void>;
  writeBoard(conversation: string, text: string, attributes: OutgoingAttribute[]): Promise<{ id?: string }>;
  editEntry(entryId: string, text: string, attributes: OutgoingAttribute[]): Promise<void>;
  postNews(text: string): Promise<void>;
  react(entryId: string, emoji: string): Promise<void>;
  entries(conversation: string, options?: { after?: string; limit?: number }): Promise<EntryInfo[]>;
}

export interface WiredPort extends RendererPort {
  readonly isReady: boolean;
  readonly isExtended: boolean;
  readonly selfUid?: number;
  rememberProfile(patch: { nick?: string; status?: string; icon?: number; iconImageBase64?: string }): void;
  fence(commandName: string, args?: string[]): Promise<void>;
  news(): Promise<NewsItem[]>;
  boards(): Promise<BoardInfo[]>;
  who(chatId: number): Promise<UserInfo[]>;
  getUser(id: number): UserInfo | undefined;
  getUsers(): UserInfo[];
  getChat(chatId: number): ChatInfo | undefined;
  isInChat(chatId: number): boolean;
  hasCapability(name: string): boolean;
  hasCapabilityVersion(name: string, version: number): boolean;
  events(options: EventsOptions): Promise<EventsResult>;
  waitUntilReady(timeoutMs?: number, signal?: AbortSignal): Promise<void>;
  start(): void;
  stop(): void;
  statusSnapshot(): unknown;
}

export function createWiredPort(client: WiredClient): WiredPort {
  return {
    get canStyle() {
      return client.hasCapability("style");
    },
    get canReply() {
      return client.hasCapabilityVersion("change", 2);
    },
    get canReact() {
      return client.hasCapabilityVersion("change", 2);
    },
    get maxTextBytes() {
      return client.maxTextBytes;
    },
    get lineLimit() {
      return client.lineLimit ?? 1;
    },
    get isReady() {
      return client.isReady;
    },
    get isExtended() {
      return client.isExtended;
    },
    get selfUid() {
      return client.selfUid;
    },
    async sendChat(chatId, text, attributes) {
      const result = await client.sendChat(chatId, text, "say", attributes);
      return result.id !== undefined ? { id: result.id } : {};
    },
    async sendPrivate(userId, text, attributes) {
      await client.sendPrivate(userId, text, attributes);
    },
    async writeBoard(conversation, text, attributes) {
      const result = await client.writeBoard(conversation, text, attributes);
      return result.id !== undefined ? { id: result.id } : {};
    },
    async editEntry(entryId, text, attributes) {
      await client.editEntry(entryId, text, attributes);
    },
    async postNews(text) {
      await client.fence("POST", [text]);
    },
    async react(entryId, emoji) {
      await client.react(entryId, emoji, true);
    },
    async entries(conversation, options) {
      const result = await client.entries(conversation, options);
      return result.entries;
    },
    rememberProfile: (patch) => client.rememberProfile(patch),
    async fence(commandName, args = []) {
      await client.fence(commandName, args);
    },
    news: () => client.news(),
    boards: () => client.boards(),
    who: (chatId) => client.who(chatId),
    getUser: (id) => client.users.get(id),
    getUsers: () => [...client.users.values()],
    getChat: (chatId) => client.chats.get(chatId),
    isInChat: (chatId) => {
      if (chatId === 1) return client.selfUid !== undefined;
      const chat = client.chats.get(chatId);
      return chat !== undefined && client.selfUid !== undefined && chat.members.has(client.selfUid);
    },
    hasCapability: (name) => client.hasCapability(name),
    hasCapabilityVersion: (name, version) => client.hasCapabilityVersion(name, version),
    events: (options) => client.events(options),
    waitUntilReady: (timeoutMs, signal) => client.waitUntilReady(timeoutMs, signal),
    start: () => client.start(),
    stop: () => client.stop(),
    statusSnapshot: () => client.statusSnapshot(),
  };
}
