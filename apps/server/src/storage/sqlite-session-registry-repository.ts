import { noteCodecFor } from './note-record-codec.js';
import type { DatabaseSync } from 'node:sqlite';
import { runInTransaction } from './sqlite-transaction.js';
import type { NewSessionRecord, SessionOrigin, SessionRecord, SessionRegistryRepository, SessionWorkspaceMove } from '../modules/sessions/session-registry.js';
import type { CoordinatorModelConfig, WorkingDirectory, WorkspaceSessionKind } from '@multivac/contracts';
import { COORDINATOR_THINKING_LEVELS, ModelContextWindowSchema, FileQuoteSourceSchema, WorkingDirectorySchema, normalizeSessionProgressHint } from '@multivac/contracts';
import { checkSchema as Check } from '../modules/validation.js';
import { Type } from 'typebox';

interface SessionRow {
  tool_auto_review_enabled: number;
  tool_auto_review_revision: number;
  daily_bound: number;
  host_note_id?: string | null;
  host_note_title?: string | null;
  host_book_id?: string | null;
  host_book_title?: string | null;
  session_id: string;
  title: string;
  kind: WorkspaceSessionKind;
  workspace_id: string;
  created_at: string;
  archived_at: string | null;
  parent_session_id: string | null;
  origin_json: string | null;
  initial_model_json: string | null;
  working_directory_kind: string | null;
  working_directory_path: string | null;
  runtime_session_ref: string | null;
  last_activity_at?: string;
  prompt_cursor: number | null;
  ended_cursor: number | null;
  progress_hint?: string | null;
}

const ACTIVITY_TYPES = `('assistant.command.handed_to_pi', 'assistant.message.delta', 'assistant.turn.started', 'assistant.turn.ended', 'assistant.tool.ended')`;

export const SESSION_ACTIVITY_MIGRATION = `CREATE INDEX IF NOT EXISTS assistant_event_projection_latest_activity
  ON assistant_event_projection(assistant_id, occurred_at DESC) WHERE event_type IN ${ACTIVITY_TYPES};`;

export const SESSION_PROGRESS_MIGRATION = `CREATE TABLE IF NOT EXISTS assistant_session_progress (
  session_id TEXT PRIMARY KEY REFERENCES assistant_session_registry(session_id) ON DELETE CASCADE,
  command_id TEXT NOT NULL,
  hint TEXT NOT NULL
);`;

export const SESSION_RESET_MIGRATION = `
  CREATE INDEX IF NOT EXISTS app_daily_session ON app_daily_item(json_extract(data, '$.sessionId'));
  CREATE TABLE IF NOT EXISTS assistant_session_reset (
    source_id TEXT NOT NULL REFERENCES assistant_session_registry(session_id) ON DELETE CASCADE,
    command_id TEXT NOT NULL,
    target_id TEXT NOT NULL REFERENCES assistant_session_registry(session_id) ON DELETE CASCADE,
    PRIMARY KEY(source_id, command_id)
  ) STRICT;`;

// SQLite 的表达式索引没有列亲和性，用一元 + 消除右侧 TEXT 亲和性，避免按每个会话扫描事项表。
// 只查派发与终态索引，不读取事件正文。与 runTraceProjections 一致，正常终态先于对账，重启中断则以对账收尾。
export const SESSION_SELECT = `
  SELECT r.session_id, r.title, r.kind, r.workspace_id, r.created_at, r.archived_at,
         r.tool_auto_review_enabled, r.tool_auto_review_revision,
         r.parent_session_id, r.origin_json, r.initial_model_json, r.working_directory_kind, r.working_directory_path,
         EXISTS(SELECT 1 FROM app_daily_link WHERE type='session' AND object_id = r.session_id) AS daily_bound,
         b.runtime_session_ref AS runtime_session_ref,
         prompt.cursor AS prompt_cursor,
         (SELECT MIN(e.cursor) FROM assistant_event_projection e INDEXED BY assistant_event_projection_type_idx
          WHERE e.assistant_id = r.session_id AND e.command_id = prompt.command_id
            AND e.event_type IN ('assistant.run.succeeded', 'assistant.run.failed', 'assistant.run.cancelled', 'assistant.command.reconciled')) AS ended_cursor,
         CASE WHEN nd.note_id IS NULL AND d.book_id IS NULL THEN p.hint END AS progress_hint,
         nd.note_id AS host_note_id, json_extract(n.record_json, '$.title') AS host_note_title,
         d.book_id AS host_book_id, json_extract(book.record_json, '$.title') AS host_book_title,
         COALESCE((SELECT e.occurred_at FROM assistant_event_projection e
           WHERE e.assistant_id = r.session_id AND e.event_type IN ${ACTIVITY_TYPES}
           ORDER BY e.occurred_at DESC LIMIT 1), r.created_at) AS last_activity_at
  FROM assistant_session_registry r
  LEFT JOIN assistant_session_binding b ON b.assistant_id = r.session_id
  LEFT JOIN assistant_session_progress p ON p.session_id = r.session_id
  LEFT JOIN reading_discussion d ON d.session_id = r.session_id
  LEFT JOIN reading_book book ON book.book_id = d.book_id
  LEFT JOIN app_note_discussion nd ON nd.session_id = r.session_id
  LEFT JOIN app_note n ON n.id = nd.note_id
  LEFT JOIN assistant_event_projection prompt ON prompt.cursor = (
    SELECT MAX(h.cursor) FROM assistant_event_projection h INDEXED BY assistant_event_projection_type_idx
    JOIN assistant_command_receipt c ON c.command_id = h.command_id
    WHERE r.kind = 'work' AND nd.note_id IS NULL AND d.book_id IS NULL
      AND r.working_directory_kind NOT IN ('task-isolated', 'worktree')
      AND h.assistant_id = r.session_id AND h.event_type = 'assistant.command.handed_to_pi' AND c.dispatch_mode = 'prompt'
  )
`;

/**
 * 来源引用损坏时视为没有来源，不阻断会话读取。选中内容的三个字段要么齐全，要么都没有
 * （Multivac 在对话中新建的子会话只带父会话的背景摘录）。
 */
function originFromColumn(value: string | null): SessionOrigin | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    if (typeof parsed.parentTitle !== 'string' || typeof parsed.parentExcerpt !== 'string') return null;
    const background = { parentTitle: parsed.parentTitle, parentExcerpt: parsed.parentExcerpt };
    if (Check(FileQuoteSourceSchema, parsed.sourceFile) && typeof parsed.text === 'string' && parsed.text) return { ...background, text: parsed.text, sourceFile: parsed.sourceFile };
    if (parsed.text === undefined && parsed.sourceRuntimeEntryId === undefined && parsed.sourceRole === undefined) {
      return background;
    }
    if (typeof parsed.text !== 'string' || !parsed.text ||
        typeof parsed.sourceRuntimeEntryId !== 'string' ||
        (parsed.sourceRole !== 'user' && parsed.sourceRole !== 'assistant')) return null;
    return { ...background, sourceRuntimeEntryId: parsed.sourceRuntimeEntryId, sourceRole: parsed.sourceRole, text: parsed.text };
  } catch {
    return null;
  }
}

/** 工作目录列缺失（尚未迁移）或类型无法识别时视为没有工作目录，由启动迁移补齐。 */
function workingDirectoryFromColumns(kind: string | null, path: string | null): WorkingDirectory | null {
  const value = { kind, path };
  return Check(WorkingDirectorySchema, value) ? value : null;
}

const InitialModelSchema = Type.Object({
  provider: Type.String({ minLength: 1 }), modelId: Type.String({ minLength: 1 }),
  thinkingLevel: Type.Enum(COORDINATOR_THINKING_LEVELS),
  source: Type.Optional(Type.Union([Type.Literal('base'), Type.Literal('controlled')])),
  profileId: Type.Optional(Type.String({ minLength: 1 })), protocol: Type.Optional(Type.String({ minLength: 1 })),
  endpoint: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  endpointMode: Type.Optional(Type.Union([Type.Literal('fixed'), Type.Literal('pi-native-dynamic')])),
  resolvedEndpoint: Type.Optional(Type.Union([Type.String(), Type.Null()])), reasoning: Type.Optional(Type.Boolean()),
  nativeWebSearch: Type.Optional(Type.Boolean()),
  imageInput: Type.Optional(Type.Boolean()),
  contextWindow: Type.Optional(ModelContextWindowSchema),
}, { additionalProperties: false });

/** 已保存的继承快照损坏时明确拒绝读取，不能把损坏解释为没有快照并套用新默认。 */
function initialModelFromColumn(value: string | null): CoordinatorModelConfig | undefined {
  if (value === null) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { /* 下方统一拒绝。 */ }
  if (!Check(InitialModelSchema, parsed)) throw new Error('子会话继承的模型快照损坏，不能改用全局默认，请核对恢复记录。');
  return parsed;
}

function sessionFromRow(row: SessionRow): SessionRecord {
  const origin = originFromColumn(row.origin_json);
  const initialModel = initialModelFromColumn(row.initial_model_json);
  const progressHint = row.progress_hint ? normalizeSessionProgressHint(row.progress_hint) : '';
  return {
    sessionId: row.session_id,
    title: row.title,
    ...(row.daily_bound ? { dailyBound: true } : {}),
    kind: row.kind,
    ...(row.kind === 'work' && !row.host_note_id && !row.host_book_id && !['task-isolated', 'worktree'].includes(row.working_directory_kind ?? '')
      ? { toolAutoReview: { enabled: row.tool_auto_review_enabled === 1, revision: row.tool_auto_review_revision } } : {}),
    ...(row.host_book_id ? { host: { kind: 'reading' as const, bookId: row.host_book_id, title: row.host_book_title ?? '书籍已失效' } } : {}),
    ...(row.host_note_id ? { host: { kind: 'note' as const, noteId: row.host_note_id, title: row.host_note_title ?? '笔记不可用' } } : {}),
    workspaceId: row.workspace_id,
    createdAt: row.created_at,
    lastActivityAt: row.last_activity_at ?? row.created_at,
    ...(row.prompt_cursor ? { navigationRun: {
      processing: row.ended_cursor === null, cursor: row.ended_cursor ?? row.prompt_cursor,
    } } : {}),
    ...(progressHint ? { progressHint } : {}),
    archivedAt: row.archived_at,
    parentSessionId: row.parent_session_id,
    originText: origin?.text ?? null,
    workingDirectory: workingDirectoryFromColumns(row.working_directory_kind, row.working_directory_path),
    runtimeSessionRef: row.runtime_session_ref,
    ...(initialModel ? { initialModel } : {}),
    origin,
  };
}

/**
 * Multivac 会话注册表的 SQLite 实现：会话标题、归属工作区、归档与工作目录。
 * 表结构与迁移由 SqliteAssistantStore 维护。
 */
export class SqliteSessionRegistryRepository implements SessionRegistryRepository {
  constructor(private readonly database: DatabaseSync) {}

  get(sessionId: string): SessionRecord | undefined {
    const row = this.database.prepare(`${SESSION_SELECT} WHERE r.session_id = ?`)
      .get(sessionId) as unknown as SessionRow | undefined;
    return row ? this.decodeSession(row) : undefined;
  }

  resetTarget(sourceId: string, commandId: string): string | undefined {
    const row = this.database.prepare('SELECT target_id FROM assistant_session_reset WHERE source_id=? AND command_id=?').get(sourceId, commandId);
    return row && String(row.target_id);
  }

  commitReset<T>(sourceId: string, commandId: string, targetId: string, persist: () => T): T {
    return runInTransaction(this.database, () => {
      const result = persist();
      this.database.prepare('INSERT INTO assistant_session_reset VALUES (?, ?, ?)').run(sourceId, commandId, targetId);
      return result;
    });
  }

  discardPreparedReset(targetId: string): void {
    runInTransaction(this.database, () => {
      if (this.get(targetId)) return;
      this.database.prepare('DELETE FROM assistant_model_selection WHERE assistant_id=?').run(targetId);
      this.database.prepare('DELETE FROM assistant_session_binding WHERE assistant_id=?').run(targetId);
    });
  }

  getProgress(sessionId: string): string | undefined {
    const row = this.database.prepare('SELECT hint FROM assistant_session_progress WHERE session_id = ?')
      .get(sessionId) as { hint?: string } | undefined;
    return row?.hint ? normalizeSessionProgressHint(row.hint) : undefined;
  }

  beginProgress(sessionId: string, commandId: string, hint: string): void {
    // 已有进展总结时保留旧总结，避免用户发“继续”等短消息时瞬间覆盖掉上下文 recap，等本轮摘要完成后再更新。
    this.database.prepare(`INSERT INTO assistant_session_progress (session_id, command_id, hint) VALUES (?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        command_id = excluded.command_id,
        hint = CASE WHEN assistant_session_progress.hint != '' THEN assistant_session_progress.hint ELSE excluded.hint END
    `).run(sessionId, commandId, hint);
  }

  updateProgress(sessionId: string, commandId: string, hint: string): boolean {
    return this.database.prepare(`UPDATE assistant_session_progress SET hint = ?
      WHERE session_id = ? AND command_id = ? AND hint != ?
    `).run(hint, sessionId, commandId, hint).changes === 1;
  }

  seedProgress(sessionId: string, hint: string): boolean {
    return this.database.prepare(`INSERT INTO assistant_session_progress (session_id, command_id, hint)
      VALUES (?, '', ?) ON CONFLICT(session_id) DO NOTHING
    `).run(sessionId, hint).changes === 1;
  }

  workLabels(sessionIds: string[]): Map<string, Pick<SessionRecord, 'title' | 'archivedAt'>> {
    if (!sessionIds.length) return new Map();
    const rows = this.database.prepare(`SELECT r.session_id, r.title, r.archived_at, nd.note_id AS host_note_id
      FROM assistant_session_registry r LEFT JOIN app_note_discussion nd ON nd.session_id = r.session_id
      WHERE r.kind = 'work' AND r.session_id IN (${sessionIds.map(() => '?').join(',')})`).all(...sessionIds) as unknown as SessionRow[];
    return new Map(rows.map(row => [row.session_id, { title: this.protectedTitle(row) ?? row.title, archivedAt: row.archived_at }]));
  }

  /** 轻量读取单个会话标题（不联表查事件投影），用于用量统计与子智能体父会话名称解析。 */
  title(sessionId: string): string | undefined {
    const row = this.database.prepare(`SELECT r.session_id, r.title, nd.note_id AS host_note_id
      FROM assistant_session_registry r LEFT JOIN app_note_discussion nd ON nd.session_id = r.session_id
      WHERE r.session_id = ?`).get(sessionId) as unknown as Pick<SessionRow, 'session_id' | 'title' | 'host_note_id'> | undefined;
    if (!row) return undefined;
    return this.protectedTitle(row) ?? row.title;
  }

  /** 批量轻量读取会话标题与所属工作区，避免在分页列表中逐条执行完整 SESSION_SELECT。 */
  summaryBatch(sessionIds: readonly string[]): Map<string, { title: string; workspaceId: string }> {
    if (!sessionIds.length) return new Map();
    const unique = [...new Set(sessionIds)];
    const rows = this.database.prepare(`SELECT r.session_id, r.title, r.workspace_id, nd.note_id AS host_note_id
      FROM assistant_session_registry r LEFT JOIN app_note_discussion nd ON nd.session_id = r.session_id
      WHERE r.session_id IN (${unique.map(() => '?').join(',')})`).all(...unique) as unknown as Array<Pick<SessionRow, 'session_id' | 'title' | 'workspace_id' | 'host_note_id'>>;
    return new Map(rows.map(row => [row.session_id, { title: this.protectedTitle(row) ?? row.title, workspaceId: row.workspace_id }]));
  }

  /** 仅查询指定工作区下未归档的普通工作会话 ID，走 workspace 联合索引。 */
  activeWorkSessionIds(workspaceId: string): string[] {
    const rows = this.database.prepare(`SELECT r.session_id
      FROM assistant_session_registry r
      LEFT JOIN reading_discussion d ON d.session_id = r.session_id
      LEFT JOIN app_note_discussion nd ON nd.session_id = r.session_id
      WHERE r.workspace_id = ? AND r.kind = 'work' AND r.archived_at IS NULL
        AND d.session_id IS NULL AND nd.session_id IS NULL
      ORDER BY r.created_at, r.rowid, r.session_id`).all(workspaceId) as unknown as Array<{ session_id: string }>;
    return rows.map(row => row.session_id);
  }

  private protectedTitle(row: Pick<SessionRow, 'host_note_id' | 'session_id' | 'title'>): string | undefined {
    const codec = noteCodecFor(this.database);
    if (!row.host_note_id || !codec?.state(row.host_note_id)) return undefined;
    // 锁定时只暴露无内容占位；内容入口另行强制验证凭证。
    try { return codec.decode<string>(row.host_note_id, 'session-title', row.session_id, row.title); }
    catch { return '加密笔记讨论'; }
  }

  private decodeSession(row: SessionRow): SessionRecord {
    const title = this.protectedTitle(row);
    return sessionFromRow(title === undefined ? row : { ...row, title, host_note_title: '加密笔记', origin_json: null });
  }

  /** workspaceId 为 null 时跨全部工作区列出；按条件生成直接谓词使联合索引生效。 */
  list(workspaceId: string | null, kind: WorkspaceSessionKind, { includeArchived = false }: { includeArchived?: boolean } = {}): SessionRecord[] {
    const clauses: string[] = ['r.kind = ?', 'd.session_id IS NULL', 'nd.session_id IS NULL'];
    const args: Array<string> = [kind];
    if (workspaceId !== null) {
      clauses.unshift('r.workspace_id = ?');
      args.unshift(workspaceId);
    }
    if (!includeArchived) {
      clauses.push('r.archived_at IS NULL');
    }
    const rows = this.database.prepare(`${SESSION_SELECT}
      WHERE ${clauses.join(' AND ')}
      ORDER BY r.created_at, r.rowid, r.session_id
    `).all(...args) as unknown as SessionRow[];
    return rows.map(row => this.decodeSession(row));
  }

  insertIfAbsent(record: NewSessionRecord): { record: SessionRecord; inserted: boolean } {
    const result = this.database.prepare(`
      INSERT OR IGNORE INTO assistant_session_registry
        (session_id, title, kind, workspace_id, created_at, archived_at, parent_session_id, origin_json,
         working_directory_kind, working_directory_path, initial_model_json, tool_auto_review_enabled)
      VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)
    `).run(
      record.sessionId, record.title, record.kind, record.workspaceId, record.createdAt,
      record.parentSessionId ?? null, record.origin ? JSON.stringify(record.origin) : null,
      record.workingDirectory.kind, record.workingDirectory.path,
      record.initialModel ? JSON.stringify(record.initialModel) : null, record.toolAutoReviewEnabled ? 1 : 0,
    );
    const winner = this.get(record.sessionId);
    if (!winner) throw new Error('Multivac 会话注册表写入后未能读取。');
    return { record: winner, inserted: result.changes === 1 };
  }

  setToolReview(sessionId: string, setting: import('@multivac/contracts').SessionToolReview): SessionRecord | undefined {
    return runInTransaction(this.database, () => {
      const result = this.database.prepare(`UPDATE assistant_session_registry
        SET tool_auto_review_enabled = ?, tool_auto_review_revision = tool_auto_review_revision + 1
        WHERE session_id = ? AND kind = 'work' AND archived_at IS NULL AND tool_auto_review_revision = ?`)
        .run(setting.enabled ? 1 : 0, sessionId, setting.revision);
      return result.changes === 1 ? this.get(sessionId) : undefined;
    });
  }

  private encodeTitle(sessionId: string, title: string): string {
    const codec = noteCodecFor(this.database), owner = codec?.owner(sessionId);
    return owner && codec?.state(owner) ? codec.encode(owner, 'session-title', sessionId, title) : title;
  }

  rename(sessionId: string, title: string): SessionRecord | undefined {
    this.database.prepare('UPDATE assistant_session_registry SET title = ? WHERE session_id = ?')
      .run(this.encodeTitle(sessionId, title), sessionId);
    return this.get(sessionId);
  }

  archiveForProject(sessionId: string, at: string, commandId: string): void {
    const result = this.database.prepare(`UPDATE assistant_session_registry SET archived_at=?, project_archive_command=?
      WHERE session_id=? AND archived_at IS NULL`).run(at, commandId, sessionId);
    if (!result.changes) throw new Error('归档会话状态已变化。');
  }

  archivedByProject(sessionId: string): boolean {
    return !!this.database.prepare('SELECT 1 FROM assistant_session_registry WHERE session_id=? AND project_archive_command IS NOT NULL').get(sessionId);
  }

  archive(sessionId: string, archivedAt: string): SessionRecord | undefined {
    this.database.prepare(`
      UPDATE assistant_session_registry SET archived_at = COALESCE(archived_at, ?) WHERE session_id = ?
    `).run(archivedAt, sessionId);
    return this.get(sessionId);
  }

  /** 清除归档时间，会话回到原工作区；未归档的会话不变。 */
  restore(sessionId: string): SessionRecord | undefined {
    this.database.prepare('UPDATE assistant_session_registry SET archived_at = NULL, project_archive_command = NULL WHERE session_id = ?')
      .run(sessionId);
    return this.get(sessionId);
  }

  /** 删除会话记录（仅供 E2E 重置空工作区；正常流程只归档，不删除）。 */
  deleteForTest(sessionId: string): void {
    this.database.prepare('DELETE FROM assistant_session_registry WHERE session_id = ?').run(sessionId);
  }

  listAll(): SessionRecord[] {
    const rows = this.database.prepare(`${SESSION_SELECT} ORDER BY r.created_at, r.session_id`)
      .all() as unknown as SessionRow[];
    return rows.map(row => this.decodeSession(row));
  }

  setWorkingDirectory(sessionId: string, workingDirectory: WorkingDirectory): SessionRecord | undefined {
    this.database.prepare(`
      UPDATE assistant_session_registry SET working_directory_kind = ?, working_directory_path = ? WHERE session_id = ?
    `).run(workingDirectory.kind, workingDirectory.path, sessionId);
    return this.get(sessionId);
  }

  /** 归入项目：工作区与工作目录在同一事务中更新；只改仍在原工作区、未归档的工作会话。 */
  moveToWorkspace(sessionId: string, move: SessionWorkspaceMove): SessionRecord | undefined {
    return runInTransaction(this.database, () => {
      const result = this.database.prepare(`
        UPDATE assistant_session_registry
        SET workspace_id = ?, working_directory_kind = ?, working_directory_path = ?
        WHERE session_id = ? AND workspace_id = ? AND kind = 'work' AND archived_at IS NULL
      `).run(
        move.toWorkspaceId, move.workingDirectory.kind, move.workingDirectory.path,
        sessionId, move.fromWorkspaceId,
      );
      return result.changes === 1 ? this.get(sessionId) : undefined;
    });
  }

  isWorkingDirectoryRecorded(path: string): boolean {
    return this.database.prepare(`
      SELECT 1 FROM assistant_session_registry WHERE working_directory_path = ? COLLATE NOCASE LIMIT 1
    `).get(path) !== undefined;
  }

  deleteIfUnbound(sessionId: string): boolean {
    const result = this.database.prepare(`
      DELETE FROM assistant_session_registry
      WHERE session_id = ? AND NOT EXISTS (
        SELECT 1 FROM assistant_session_binding WHERE assistant_id = assistant_session_registry.session_id
      )
    `).run(sessionId);
    return result.changes === 1;
  }
}
