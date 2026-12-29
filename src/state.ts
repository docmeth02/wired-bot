import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";

export interface StoredMessage {
  conversation: string;
  entryId?: string;
  senderUid?: number;
  senderLogin?: string;
  senderNick?: string;
  kind: string;
  text: string;
  at: string;
}

export interface OwnEntry {
  entryId: string;
  conversation: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface AuditRecord {
  actorUid?: number;
  actorLogin?: string;
  command: string;
  changedFields?: string[];
  contentLength?: number;
  contentHash?: string;
}

interface MessageRow {
  id: number;
  conversation: string;
  entry_id: string | null;
  sender_uid: number | null;
  sender_login: string | null;
  sender_nick: string | null;
  kind: string;
  text: string;
  at: string;
}

interface SettingRow {
  value: string;
}

export class BotState {
  private readonly db: Database;
  readonly path: string;
  readonly maxTail: number;

  constructor(dbPath: string, maxTail = 50) {
    this.path = dbPath;
    this.maxTail = maxTail;
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new Database(dbPath, { create: true });
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA journal_mode = DELETE;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by TEXT
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation TEXT NOT NULL,
        entry_id TEXT,
        sender_uid INTEGER,
        sender_login TEXT,
        sender_nick TEXT,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_entry
        ON messages(conversation, entry_id) WHERE entry_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation, id);
      CREATE TABLE IF NOT EXISTS conversation_state (
        conversation TEXT PRIMARY KEY,
        last_seen_entry_id TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS own_entries (
        entry_id TEXT PRIMARY KEY,
        conversation TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_own_entries_conv ON own_entries(conversation);
      CREATE TABLE IF NOT EXISTS processed (
        dedupe_key TEXT PRIMARY KEY,
        at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS private_chats (
        chat_id INTEGER PRIMARY KEY,
        joined_at TEXT NOT NULL,
        last_active_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS joins (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        inviter_uid INTEGER,
        chat_id INTEGER NOT NULL,
        at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_joins_at ON joins(at);
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        actor_uid INTEGER,
        actor_login TEXT,
        command TEXT NOT NULL,
        changed_fields TEXT,
        content_length INTEGER,
        content_hash TEXT
      );
      CREATE TABLE IF NOT EXISTS news_seen (
        hash TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        at TEXT NOT NULL
      );
    `);
    if (dbPath !== ":memory:") {
      try {
        chmodSync(path.resolve(dbPath), 0o600);
      } catch {
        // The file may not exist yet only in unusual filesystem races.
      }
    }
  }

  close(): void {
    this.db.close();
  }

  getSetting<T = unknown>(key: string): T | undefined {
    const row = this.db.query("SELECT value FROM settings WHERE key = ?").get(key) as SettingRow | null;
    if (!row) return undefined;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return undefined;
    }
  }

  setSetting(key: string, value: unknown, updatedBy = "system", at = new Date().toISOString()): void {
    this.db
      .query(
        "INSERT INTO settings(key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by",
      )
      .run(key, JSON.stringify(value), at, updatedBy);
  }

  deleteSetting(key: string): void {
    this.db.query("DELETE FROM settings WHERE key = ?").run(key);
  }

  getAllSettings(): Record<string, unknown> {
    const rows = this.db.query("SELECT key, value FROM settings").all() as Array<{ key: string; value: string }>;
    const result: Record<string, unknown> = {};
    for (const row of rows) {
      try {
        result[row.key] = JSON.parse(row.value);
      } catch {
        result[row.key] = row.value;
      }
    }
    return result;
  }

  recordMessage(message: StoredMessage): number {
    let rowId = 0;
    this.db.transaction(() => {
      if (message.entryId) {
        const existing = this.db
          .query("SELECT id FROM messages WHERE conversation = ? AND entry_id = ?")
          .get(message.conversation, message.entryId) as { id: number } | null;
        if (existing) {
          this.db
            .query(
              "UPDATE messages SET sender_uid = COALESCE(?, sender_uid), sender_login = COALESCE(?, sender_login), sender_nick = COALESCE(?, sender_nick), kind = ?, text = ?, at = ? WHERE id = ?",
            )
            .run(
              message.senderUid ?? null,
              message.senderLogin ?? null,
              message.senderNick ?? null,
              message.kind,
              message.text,
              message.at,
              existing.id,
            );
          rowId = existing.id;
        } else {
          rowId = this.insertMessage(message);
        }
      } else {
        rowId = this.insertMessage(message);
      }
      this.db
        .query(
          "DELETE FROM messages WHERE conversation = ? AND id NOT IN " +
            "(SELECT id FROM messages WHERE conversation = ? ORDER BY id DESC LIMIT ?)",
        )
        .run(message.conversation, message.conversation, this.maxTail);
    })();
    return rowId;
  }

  updateMessageText(id: number, text: string): void {
    this.db.query("UPDATE messages SET text = ? WHERE id = ?").run(text, id);
  }

  private insertMessage(message: StoredMessage): number {
    const result = this.db
      .query(
        "INSERT INTO messages(conversation, entry_id, sender_uid, sender_login, sender_nick, kind, text, at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        message.conversation,
        message.entryId ?? null,
        message.senderUid ?? null,
        message.senderLogin ?? null,
        message.senderNick ?? null,
        message.kind,
        message.text,
        message.at,
      );
    return Number(result.lastInsertRowid);
  }

  getMessages(conversation: string, limit?: number): StoredMessage[] {
    return this.queryMessages("SELECT * FROM messages WHERE conversation = ? ORDER BY id DESC LIMIT ?", [conversation, limit ?? this.maxTail]);
  }

  getMessagesUpTo(conversation: string, upToId: number, limit?: number): StoredMessage[] {
    return this.queryMessages(
      "SELECT * FROM messages WHERE conversation = ? AND id <= ? ORDER BY id DESC LIMIT ?",
      [conversation, upToId, limit ?? this.maxTail],
    );
  }

  private queryMessages(sql: string, params: Array<string | number>): StoredMessage[] {
    const rows = this.db.query(sql).all(...params) as MessageRow[];
    return rows.reverse().map((row) => ({
      conversation: row.conversation,
      ...(row.entry_id !== null ? { entryId: row.entry_id } : {}),
      ...(row.sender_uid !== null ? { senderUid: row.sender_uid } : {}),
      ...(row.sender_login !== null ? { senderLogin: row.sender_login } : {}),
      ...(row.sender_nick !== null ? { senderNick: row.sender_nick } : {}),
      kind: row.kind,
      text: row.text,
      at: row.at,
    }));
  }

  markProcessed(dedupeKey: string, at = new Date().toISOString()): boolean {
    const result = this.db.query("INSERT OR IGNORE INTO processed(dedupe_key, at) VALUES (?, ?)").run(dedupeKey, at);
    return result.changes > 0;
  }

  hasProcessed(dedupeKey: string): boolean {
    return this.db.query("SELECT 1 AS found FROM processed WHERE dedupe_key = ?").get(dedupeKey) !== null;
  }

  prune(nowMs = Date.now()): void {
    const processedCutoff = new Date(nowMs - 7 * 24 * 60 * 60 * 1000).toISOString();
    const newsCutoff = new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString();
    const joinsCutoff = nowMs - 48 * 60 * 60 * 1000;
    this.db.transaction(() => {
      this.db.query("DELETE FROM processed WHERE at < ?").run(processedCutoff);
      this.db.query("DELETE FROM news_seen WHERE at < ?").run(newsCutoff);
      this.db.query("DELETE FROM joins WHERE at < ?").run(joinsCutoff);
    })();
  }

  setLastEntryId(conversation: string, entryId: string, at = new Date().toISOString()): void {
    this.db
      .query(
        "INSERT INTO conversation_state(conversation, last_seen_entry_id, updated_at) VALUES (?, ?, ?) " +
          "ON CONFLICT(conversation) DO UPDATE SET last_seen_entry_id = excluded.last_seen_entry_id, updated_at = excluded.updated_at",
      )
      .run(conversation, entryId, at);
  }

  getLastEntryId(conversation: string): string | undefined {
    const row = this.db
      .query("SELECT last_seen_entry_id FROM conversation_state WHERE conversation = ?")
      .get(conversation) as { last_seen_entry_id: string | null } | null;
    return row?.last_seen_entry_id ?? undefined;
  }

  getTrackedConversations(): string[] {
    const rows = this.db
      .query("SELECT conversation FROM conversation_state UNION SELECT conversation FROM own_entries")
      .all() as Array<{ conversation: string }>;
    return rows.map((row) => row.conversation);
  }

  addOwnEntry(entryId: string, conversation: string, status: string, at = new Date().toISOString()): void {
    this.db
      .query(
        "INSERT INTO own_entries(entry_id, conversation, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT(entry_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at",
      )
      .run(entryId, conversation, status, at, at);
  }

  isOwnEntry(entryId: string): boolean {
    const row = this.db.query("SELECT 1 AS found FROM own_entries WHERE entry_id = ?").get(entryId) as { found: number } | null;
    return row !== null;
  }

  getOwnEntryIds(conversation?: string): string[] {
    const rows = conversation
      ? (this.db.query("SELECT entry_id FROM own_entries WHERE conversation = ? ORDER BY created_at").all(conversation) as Array<{ entry_id: string }>)
      : (this.db.query("SELECT entry_id FROM own_entries ORDER BY created_at").all() as Array<{ entry_id: string }>);
    return rows.map((row) => row.entry_id);
  }

  listPrivateChats(): number[] {
    const rows = this.db.query("SELECT chat_id FROM private_chats ORDER BY last_active_at ASC").all() as Array<{ chat_id: number }>;
    return rows.map((row) => row.chat_id);
  }

  listPrivateChatsByActivity(): Array<{ chatId: number; lastActiveAt: string }> {
    const rows = this.db
      .query("SELECT chat_id, last_active_at FROM private_chats ORDER BY last_active_at ASC, chat_id ASC")
      .all() as Array<{
      chat_id: number;
      last_active_at: string;
    }>;
    return rows.map((row) => ({ chatId: row.chat_id, lastActiveAt: row.last_active_at }));
  }

  joinPrivateChat(chatId: number, inviterUid: number | null, nowMs: number): boolean {
    const iso = new Date(nowMs).toISOString();
    let inserted = false;
    this.db.transaction(() => {
      const result = this.db
        .query("INSERT OR IGNORE INTO private_chats(chat_id, joined_at, last_active_at) VALUES (?, ?, ?)")
        .run(chatId, iso, iso);
      inserted = result.changes > 0;
      if (inserted) {
        this.db.query("INSERT INTO joins(inviter_uid, chat_id, at) VALUES (?, ?, ?)").run(inviterUid, chatId, nowMs);
      } else {
        this.db.query("UPDATE private_chats SET last_active_at = ? WHERE chat_id = ?").run(iso, chatId);
      }
    })();
    return inserted;
  }

  touchPrivateChat(chatId: number, nowMs = Date.now()): void {
    this.db.query("UPDATE private_chats SET last_active_at = ? WHERE chat_id = ?").run(new Date(nowMs).toISOString(), chatId);
  }

  removePrivateChat(chatId: number): void {
    this.db.query("DELETE FROM private_chats WHERE chat_id = ?").run(chatId);
  }

  countJoinsSince(sinceMs: number): number {
    const row = this.db.query("SELECT COUNT(*) AS count FROM joins WHERE at >= ?").get(sinceMs) as { count: number };
    return row.count;
  }

  lastJoinByInviterSince(inviterUid: number, sinceMs: number): number | undefined {
    const row = this.db
      .query("SELECT MAX(at) AS at FROM joins WHERE inviter_uid = ? AND at >= ?")
      .get(inviterUid, sinceMs) as { at: number | null };
    return row.at ?? undefined;
  }

  audit(record: AuditRecord, at = new Date().toISOString()): void {
    this.db
      .query(
        "INSERT INTO audit(at, actor_uid, actor_login, command, changed_fields, content_length, content_hash) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        at,
        record.actorUid ?? null,
        record.actorLogin ?? null,
        record.command,
        record.changedFields ? JSON.stringify(record.changedFields) : null,
        record.contentLength ?? null,
        record.contentHash ?? null,
      );
  }

  getAudit(): Array<{
    at: string;
    actorUid: number | null;
    actorLogin: string | null;
    command: string;
    changedFields: string[];
    contentLength: number | null;
    contentHash: string | null;
  }> {
    const rows = this.db.query("SELECT * FROM audit ORDER BY id").all() as Array<{
      at: string;
      actor_uid: number | null;
      actor_login: string | null;
      command: string;
      changed_fields: string | null;
      content_length: number | null;
      content_hash: string | null;
    }>;
    return rows.map((row) => ({
      at: row.at,
      actorUid: row.actor_uid,
      actorLogin: row.actor_login,
      command: row.command,
      changedFields: row.changed_fields ? (JSON.parse(row.changed_fields) as string[]) : [],
      contentLength: row.content_length,
      contentHash: row.content_hash,
    }));
  }

  hasNewsSeen(hash: string, kind?: string): boolean {
    if (kind !== undefined) {
      return this.db.query("SELECT 1 AS found FROM news_seen WHERE hash = ? AND kind = ?").get(hash, kind) !== null;
    }
    return this.db.query("SELECT 1 AS found FROM news_seen WHERE hash = ?").get(hash) !== null;
  }

  markNewsSeen(hash: string, kind: string, at = new Date().toISOString()): boolean {
    const result = this.db.query("INSERT OR IGNORE INTO news_seen(hash, kind, at) VALUES (?, ?, ?)").run(hash, kind, at);
    return result.changes > 0;
  }

  clearAll(): void {
    this.db.transaction(() => {
      for (const table of ["settings", "messages", "conversation_state", "own_entries", "processed", "private_chats", "joins", "audit", "news_seen"]) {
        this.db.exec(`DELETE FROM ${table}`);
      }
    })();
  }
}
