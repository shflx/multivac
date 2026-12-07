import { noteCodecFor } from './note-record-codec.js';
import type { DatabaseSync } from 'node:sqlite';
import type { SessionFileReference } from '@multivac/contracts';
import { SessionFileReferenceSchema } from '@multivac/contracts';
import { checkSchema as Check } from '../modules/validation.js';
import { Type } from 'typebox';
import type { MessageFileSourceRepository } from '../application/message-file-sources.js';
import { databaseReadVersion } from './sqlite-statement-cache.js';

const SessionFileReferencesSchema = Type.Array(SessionFileReferenceSchema, { maxItems: 20 });

/**
 * 消息附带文件来源的 SQLite 实现：按会话、执行器会话与消息条目首写保存，内容损坏时按空列表读取。
 * 表结构与迁移由 SqliteAssistantStore 维护。
 */
export class SqliteMessageFileSourceRepository implements MessageFileSourceRepository {
  private cacheVersion = '';
  private readonly cache = new Map<string, SessionFileReference[] | null>();

  constructor(private readonly database: DatabaseSync) {}

  private syncCache(): void {
    const version = databaseReadVersion(this.database);
    if (version !== this.cacheVersion) {
      this.cache.clear();
      this.cacheVersion = version;
    }
  }

  get(sessionId: string, runtimeSessionId: string, entryId: string): SessionFileReference[] | null {
    const codec = noteCodecFor(this.database);
    const owner = codec?.owner(sessionId);
    const isProtected = Boolean(owner && codec?.state(owner));
    const cacheKey = isProtected ? null : `${sessionId}\0${runtimeSessionId}\0${entryId}`;
    if (cacheKey !== null) {
      this.syncCache();
      if (this.cache.has(cacheKey)) return this.cache.get(cacheKey)!;
    }
    const row = this.database.prepare('SELECT references_json FROM assistant_message_file_source WHERE session_id = ? AND runtime_session_id = ? AND runtime_entry_id = ?').get(sessionId, runtimeSessionId, entryId) as { references_json: string } | undefined;
    if (!row) {
      if (cacheKey !== null) {
        if (this.cache.size >= 1024) this.cache.clear();
        this.cache.set(cacheKey, null);
      }
      return null;
    }
    const json = isProtected ? JSON.stringify(codec!.decode(owner!, 'message-files', `${runtimeSessionId}:${entryId}`, row.references_json)) : row.references_json;
    let parsed: SessionFileReference[];
    if (json === '[]') {
      parsed = [];
    } else {
      try {
        const value: unknown = JSON.parse(json);
        parsed = Check(SessionFileReferencesSchema, value) ? value : [];
      } catch {
        parsed = [];
      }
    }
    if (cacheKey !== null) {
      if (this.cache.size >= 1024) this.cache.clear();
      this.cache.set(cacheKey, parsed);
    }
    return parsed;
  }

  putIfAbsent(sessionId: string, runtimeSessionId: string, entryId: string, references: SessionFileReference[]): void {
    this.database.prepare('INSERT OR IGNORE INTO assistant_message_file_source (session_id, runtime_session_id, runtime_entry_id, references_json) VALUES (?, ?, ?, ?)').run(sessionId, runtimeSessionId, entryId, (() => { const codec = noteCodecFor(this.database), owner = codec?.owner(sessionId); return owner && codec ? codec.encode(owner, 'message-files', `${runtimeSessionId}:${entryId}`, references) : JSON.stringify(references); })());
  }
}
