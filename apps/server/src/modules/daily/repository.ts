import type { DailyQuery } from '../../application/daily-query.js';
import { SqliteDailyWork, userMessage } from '../../storage/sqlite-daily-work.js';
import { checkSchema } from '../validation.js';
import { readDailyReceipt } from './migration.js';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { DailyItemSchema, dailyDate, validDailyDate, type DailyCommand, type DailyLinkCommand, type DailyReceipt, type DailyOpenSession, type DailyConvert, type DailyConvertReceipt, type DailyDraft, type DailyImage, type DailyItem, type DailyReferenceLabel, type DailyView } from '@multivac/contracts';
import { jsonSha256Fingerprint } from '../fingerprint.js';
import { runInTransaction } from '../../storage/sqlite-transaction.js';
import { databaseReadVersion } from '../../storage/sqlite-statement-cache.js';

export const DAILY_MIGRATION = `
  CREATE TABLE IF NOT EXISTS app_daily_item (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, date TEXT, completed_at TEXT,
    position INTEGER NOT NULL, data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS app_daily_view ON app_daily_item (completed_at, kind, date, position);
  CREATE TABLE IF NOT EXISTS app_daily_command (
    id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, receipt TEXT NOT NULL
  );
`;

export const DAILY_IMAGE_MIGRATION = `
  CREATE TABLE IF NOT EXISTS app_daily_image (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, mime_type TEXT NOT NULL, bytes INTEGER NOT NULL, created_at TEXT NOT NULL
  );
`;

export const DAILY_SESSION_MIGRATION = `
  CREATE TABLE IF NOT EXISTS app_daily_session_action (
    item_id TEXT PRIMARY KEY REFERENCES app_daily_item(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    action TEXT CHECK (action IN ('archive', 'restore')),
    archived_at TEXT
  );
  CREATE INDEX IF NOT EXISTS app_daily_session_pending ON app_daily_session_action(item_id) WHERE action IS NOT NULL;
`;

export interface DailySessionAction {
  itemId: string;
  sessionId: string;
  action: 'archive' | 'restore';
  archivedAt: string | null;
}

export class DailyError extends Error {
  constructor(message: string, readonly status = 400, readonly current?: DailyItem, readonly code?: 'DAILY_CONFIRM_RUNNING') { super(message); }
}

// 网络重试可重排对象键，但图片和批量录入的数组顺序属于命令身份。
function commandFingerprint(input: unknown): string {
  const json = JSON.stringify(input, (_, value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
  return `v2:${createHash('sha256').update(json).digest('hex')}`;
}

const dailyFormatters = new Map<string, { format: Intl.DateTimeFormat; directIso: boolean }>();
const ISO_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** 缓存按时区划分的日期格式化器，避免每次列表查询与 SQLite UDF 调用重复构造 Intl.DateTimeFormat。 */
function cachedDailyDate(at: Date, zone: string): string {
  let entry = dailyFormatters.get(zone);
  if (!entry) {
    const format = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
    const directIso = ISO_DAY_PATTERN.test(format.format(new Date(0)));
    if (dailyFormatters.size >= 64) {
      const oldest = dailyFormatters.keys().next().value;
      if (oldest !== undefined) dailyFormatters.delete(oldest);
    }
    entry = { format, directIso };
    dailyFormatters.set(zone, entry);
  }
  return entry.directIso ? entry.format.format(at) : dailyDate(at, zone);
}

function readItem(data: unknown): DailyItem {
  const item: unknown = JSON.parse(String(data));
  if (!checkSchema(DailyItemSchema, item)) throw new DailyError('事项数据无效。', 503);
  return item;
}

const state = "json_extract(data, '$.phase.state')";
const todo = `completed_at IS NULL AND ${state} = 'todo'`;
const membership: Record<DailyView, string> = {
  today: `completed_at IS NULL AND (${state} = 'doing' OR (${state} = 'todo' AND date <= ?))`,
  later: `${todo} AND (date > ? OR date IS NULL)`,
  done: 'completed_at IS NOT NULL',
  'done-today': 'completed_at IS NOT NULL AND daily_local_day(completed_at, ?) = ?',
  doing: `completed_at IS NULL AND ${state} = 'doing'`,
  parked: `completed_at IS NULL AND ${state} = 'parked'`,
};

export class DailyRepository {
  readonly work: SqliteDailyWork;
  private listCacheVersion = '';
  private readonly listCache = new Map<string, { items: DailyItem[]; total: number; nextOffset: number | null; hasEarlier?: boolean }>();

  constructor(private readonly db: DatabaseSync, private readonly now = () => new Date()) {
    this.work = new SqliteDailyWork(db, now);
    db.function('daily_local_day', { deterministic: true }, (at, zone) => cachedDailyDate(new Date(String(at)), String(zone)));
  }

  list(view: DailyView, zone: string, offset: number, limit: number, sinceDay?: string, beforeDay?: string) {
    const boundary = sinceDay ?? beforeDay;
    if (boundary !== undefined && (view !== 'done' ||
        (sinceDay !== undefined && beforeDay !== undefined) || !validDailyDate(boundary))) {
      throw new DailyError('完成日期范围无效。');
    }
    let today: string;
    try { today = cachedDailyDate(this.now(), zone); }
    catch { throw new DailyError('时区无效。'); }
    const version = databaseReadVersion(this.db);
    if (version !== this.listCacheVersion) {
      this.listCache.clear();
      this.listCacheVersion = version;
    }
    const cacheKey = `${view}|${zone}|${today}|${offset}|${limit}|${sinceDay}|${beforeDay}`;
    const cached = this.listCache.get(cacheKey);
    if (cached) return cached;
    const args = view === 'done-today' ? [zone, today] : view === 'later' || view === 'today' ? [today] : [];
    let where = membership[view];
    if (boundary) {
      where += ` AND daily_local_day(completed_at, ?) ${sinceDay ? '>=' : '<'} ?`;
      args.push(zone, boundary);
    }
    const order = view === 'done' || view === 'done-today' ? 'completed_at DESC, id' : view === 'today' ? `${state}, position, id` : 'position, id';
    const total = Number(this.db.prepare(`SELECT count(*) AS total FROM app_daily_item WHERE ${where}`).get(...args)?.total);
    const items = this.db.prepare(`SELECT data FROM app_daily_item WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .all(...args, limit, offset).map(row => readItem(row.data));
    const result = {
      items, total, nextOffset: offset + items.length < total ? offset + items.length : null,
      ...(sinceDay ? { hasEarlier: !!this.db.prepare(`SELECT 1 FROM app_daily_item
        WHERE completed_at IS NOT NULL AND daily_local_day(completed_at, ?) < ? LIMIT 1`).get(zone, sinceDay) } : {}),
    };
    if (this.listCache.size >= 64) this.listCache.clear();
    this.listCache.set(cacheKey, result);
    return result;
  }

  referenceCandidates(projectId: string): DailyReferenceLabel[] {
    return this.db.prepare(`SELECT id, json_extract(data, '$.title') AS title FROM app_daily_item
      WHERE completed_at IS NULL AND json_extract(data, '$.projectId') = ? ORDER BY position, id`)
      .all(projectId).map(row => ({ id: String(row.id), title: String(row.title) }));
  }

  get(id: string): DailyItem | undefined {
    const row = this.db.prepare('SELECT data FROM app_daily_item WHERE id = ?').get(id);
    return row ? readItem(row.data) : undefined;
  }

  require(id: string, revision: number): DailyItem {
    const item = this.get(id);
    if (!item) throw new DailyError('事项不存在。', 404);
    if (item.revision !== revision) throw new DailyError('事项已更新，请核对最新内容。', 409, item);
    return item;
  }

  private addCreatedLink(itemId: string, type: 'task' | 'session', target: string) {
    this.db.prepare("INSERT INTO app_daily_link VALUES (?, ?, ?, 'created', ?)").run(type, target, itemId, this.now().toISOString());
  }

  reserveSession(input: DailyOpenSession) {
    const { id, revision, commandId } = input;
    const fingerprint = commandFingerprint(['session', input]);
    return runInTransaction(this.db, () => {
      const replay = this.replay(commandId, fingerprint, id);
      if (replay) {
        const sessionId = replay.createdSessionId;
        const item = replay.items[0];
        if (!sessionId || item?.id !== id || !this.db.prepare(`SELECT 1 FROM app_daily_link
          WHERE type='session' AND object_id=? AND item_id=? AND origin='created'`).get(sessionId, id)) {
          throw new DailyError('原会话关联已移除。', 409, this.get(id));
        }
        return { item, sessionId, created: false };
      }
      const current = this.require(id, revision);
      this.requireProject(current.projectId);
      const item = this.save({ ...current, revision: revision + 1 });
      const sessionId = randomUUID();
      this.addCreatedLink(id, 'session', sessionId);
      this.record(commandId, fingerprint, [item], { createdSessionId: sessionId });
      return { item, sessionId, created: true };
    });
  }

  activateMessagedItems(): number {
    return runInTransaction(this.db, () => {
      const rows = this.db.prepare(`SELECT data FROM app_daily_item i WHERE ${todo} AND EXISTS (
        SELECT 1 FROM app_daily_link l WHERE l.item_id=i.id AND l.type='session' AND l.origin='created'
        AND ${userMessage('l.object_id')})`).all();
      for (const row of rows) {
        const item = readItem(row.data);
        this.save({ ...item, phase: { state: 'doing' }, revision: item.revision + 1 });
      }
      return rows.length;
    });
  }

  private save(item: DailyItem): DailyItem {
    this.db.prepare(`INSERT INTO app_daily_item (id,date,completed_at,position,data) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET date=excluded.date, completed_at=excluded.completed_at,
        position=excluded.position, data=excluded.data`).run(item.id, item.date, item.completedAt, item.position, JSON.stringify(item));
    return item;
  }

  private requireProject(projectId: string | null) {
    if (projectId !== null && !this.db.prepare('SELECT 1 FROM project WHERE project_id=? AND deleted_at IS NULL').get(projectId)) {
      throw new DailyError('项目不存在，请重新选择。');
    }
  }

  private validate(input: DailyDraft): DailyDraft {
    this.requireProject(input.projectId);
    if (!input.title.trim() || (input.date !== null && !validDailyDate(input.date)) || (input.deadline && !validDailyDate(input.deadline.date))) {
      throw new DailyError('请检查标题和日期。');
    }
    return { ...input, title: input.title.trim() };
  }

  private nextPosition(): number {
    return Number(this.db.prepare('SELECT coalesce(max(position), 0) AS last FROM app_daily_item').get()?.last) + 1;
  }

  private sort(item: DailyItem, date: string | null, beforeId: string | null): DailyItem {
    if (date !== null && !validDailyDate(date)) throw new DailyError('日期无效。');
    if (item.completedAt || item.phase.state !== 'todo') throw new DailyError('只可调整待办事项的顺序。', 409, item);
    if (!beforeId || beforeId === item.id) return this.save({ ...item, date, position: beforeId ? item.position : this.nextPosition() });
    const rows = this.db.prepare(`SELECT data FROM app_daily_item WHERE id != ? AND ${todo}
      ORDER BY position, id`).all(item.id).map(row => readItem(row.data));
    const index = rows.findIndex(row => row.id === beforeId);
    if (index < 0) throw new DailyError('排序目标已变化，请重试。', 409);
    rows.splice(index, 0, { ...item, date });
    const start = this.nextPosition();
    const sorted = rows.map((row, index) => this.save({ ...row, position: start + index, revision: row.id === item.id ? row.revision : row.revision + 1 }));
    return sorted[index]!;
  }

  private replay(id: string, fingerprint: string, itemId?: string, legacyInput?: DailyCommand | DailyLinkCommand) {
    const saved = this.db.prepare('SELECT fingerprint, receipt FROM app_daily_command WHERE id = ?').get(id);
    if (!saved) return null;
    // 旧账本没有保存请求，只能按当时的原始字段顺序核对，不重写历史。
    const expected = legacyInput && !String(saved.fingerprint).startsWith('v2:') ? jsonSha256Fingerprint(legacyInput) : fingerprint;
    if (saved.fingerprint !== expected) throw new DailyError('命令已用于其他操作。', 409, itemId ? this.get(itemId) : undefined);
    return readDailyReceipt(String(saved.receipt));
  }

  private record(id: string, fingerprint: string, items: DailyItem[], target?: { createdTaskId: string } | { createdSessionId: string }) {
    const receipt = { items, ...target };
    this.db.prepare('INSERT INTO app_daily_command VALUES (?, ?, ?)').run(id, fingerprint, JSON.stringify(receipt));
  }

  taskLinks(selection: { ids: string[] } | { taskId: string }) {
    const rows = this.db.prepare(`SELECT i.id, t.task_id FROM app_daily_link l
      JOIN app_daily_item i ON i.id=l.item_id
      JOIN task t ON t.task_id=l.object_id AND json_extract(t.record_json,'$.deletedAt') IS NULL
      WHERE l.type='task' AND l.origin='created' AND ${'ids' in selection
        ? 'l.item_id IN (SELECT value FROM json_each(?))' : 'l.object_id=?'}
      ORDER BY i.id`).all('ids' in selection ? JSON.stringify(selection.ids) : selection.taskId);
    return rows.map(row => ({ itemId: String(row.id), taskId: String(row.task_id) }));
  }

  requireConvertible(input: DailyConvert): DailyItem | DailyDraft {
    this.requireProject(input.projectId);
    if (input.kind === 'createWithTask') {
      if (input.draft.projectId && input.draft.projectId !== input.projectId) throw new DailyError('请沿用事项所属项目。');
      return this.validate(input.draft);
    }
    const item = this.require(input.id, input.revision);
    if (item.completedAt || this.db.prepare("SELECT 1 FROM app_daily_link WHERE item_id=? AND type='task'").get(input.id)) {
      throw new DailyError('只可转换未完成且未关联任务的事项。', 409, item);
    }
    if (item.projectId && item.projectId !== input.projectId) throw new DailyError('请沿用事项所属项目。', 409, item);
    return item;
  }

  conversionReceipt(input: DailyConvert): DailyConvertReceipt | null {
    const receipt = this.replay(input.commandId, commandFingerprint(input), input.kind === 'convert' ? input.id : undefined);
    if (!receipt) return null;
    if (!receipt.createdTaskId || receipt.items.length !== 1) throw new DailyError('任务创建结果无法核对。', 409);
    return { items: receipt.items, createdTaskId: receipt.createdTaskId };
  }

  /** 只由任务创建事务调用；不在这里另开事务或发布事件。 */
  finishTaskCreation(input: DailyConvert, taskId: string): void {
    if (this.conversionReceipt(input)) throw new DailyError('任务已登记，请核对原命令。', 409);
    const draft = this.requireConvertible(input);
    const item = 'revision' in draft
      ? { ...draft, revision: draft.revision + 1 }
      : { ...draft, id: randomUUID(), position: this.nextPosition(), createdAt: this.now().toISOString(), completedAt: null, revision: 1 };
    const saved = this.save({ ...item, projectId: input.kind === 'convert' ? item.projectId : input.projectId, phase: { state: 'doing' } });
    this.addCreatedLink(saved.id, 'task', taskId);
    this.record(input.commandId, commandFingerprint(input), [saved], { createdTaskId: taskId });
  }

  command(input: DailyCommand | DailyLinkCommand, query?: DailyQuery, committed?: () => void): DailyReceipt {
    const fingerprint = commandFingerprint(input);
    const result = runInTransaction(this.db, () => {
      const itemId = 'id' in input ? input.id : input.kind === 'claim' && 'id' in input.target ? input.target.id : undefined;
      const replay = this.replay(input.commandId, fingerprint, itemId, input);
      if (replay) return { items: replay.items, changed: false };
      const items = this.apply(input, query);
      this.record(input.commandId, fingerprint, items);
      return { items, changed: true };
    });
    if (result.changed) committed?.();
    return { items: result.items };
  }

  private link(input: DailyLinkCommand, query: DailyQuery, now: string): DailyItem[] {
    const { ref } = input;
    const objectId = ref.type === 'task' ? ref.taskId : ref.type === 'session' ? ref.sessionId : ref.terminalId;
    if (input.kind === 'unlink') {
      const item = this.require(input.id, input.revision);
      const removed = this.db.prepare('DELETE FROM app_daily_link WHERE type=? AND object_id=? AND item_id=?')
        .run(ref.type, objectId, item.id);
      if (!removed.changes) throw new DailyError('关联已变化，请刷新。', 409, item);
      if (ref.type === 'session') this.clearSessionAction(item.id, objectId);
      return [this.save({ ...item, revision: item.revision + 1 })];
    }
    if (!query.isUnassigned(ref, input.zone, input.readCursor)) {
      const current = input.kind === 'claim' && 'id' in input.target ? this.get(input.target.id) : undefined;
      throw new DailyError('对象已不在未归入列表。', 409, current);
    }
    if (input.kind === 'ignore') {
      this.db.prepare('INSERT INTO app_daily_ignore VALUES (?,?,?)').run(ref.type, objectId, now);
      return [];
    }
    let item: DailyItem;
    if ('id' in input.target) {
      const current = this.require(input.target.id, input.target.revision);
      if (current.completedAt) throw new DailyError('只能归入未完成的事项。', 409, current);
      this.requireProject(current.projectId);
      item = this.save({ ...current, revision: current.revision + 1,
        phase: current.phase.state === 'parked' ? current.phase : { state: 'doing' } });
    } else {
      const { title, projectId = this.work.sourceProjectId(ref) } = input.target;
      const draft = this.validate({ title, projectId, date: null, time: null, deadline: null, important: false, source: null });
      item = this.save({ ...draft, id: randomUUID(), revision: 1, createdAt: now, completedAt: null,
        position: this.nextPosition(), phase: { state: 'doing' } });
    }
    this.db.prepare("INSERT INTO app_daily_link VALUES (?,?,?,'claimed',?)").run(ref.type, objectId, item.id, now);
    return [item];
  }

  pendingSessionActions(itemId?: string): DailySessionAction[] {
    const query = `SELECT a.item_id AS itemId, a.session_id AS sessionId, a.action, a.archived_at AS archivedAt
      FROM app_daily_session_action a JOIN app_daily_item i ON i.id=a.item_id
      JOIN app_daily_link l ON l.type='session' AND l.object_id=a.session_id AND l.item_id=a.item_id AND l.origin='created'
      WHERE a.action IS NOT NULL AND (a.action='archive')=(i.completed_at IS NOT NULL)`;
    const rows = itemId ? this.db.prepare(`${query} AND a.item_id = ?`).all(itemId) : this.db.prepare(query).all();
    return rows.map(row => ({
      itemId: String(row.itemId), sessionId: String(row.sessionId), action: row.action as DailySessionAction['action'],
      archivedAt: row.archivedAt === null ? null : String(row.archivedAt),
    }));
  }

  /** 归档记录和归档来源一同提交，避免重启后把自动归档误判为手动归档。 */
  commitSessionArchive<T extends { archivedAt: string | null }>(itemId: string, sessionId: string, persist: () => T | undefined): T | undefined {
    return runInTransaction(this.db, () => {
      const archived = persist();
      if (!archived?.archivedAt) throw new Error('未保存关联会话的归档记录。');
      const marker = this.db.prepare(`UPDATE app_daily_session_action SET action=NULL, archived_at=?
        WHERE item_id=? AND session_id=? AND action='archive' AND EXISTS (
          SELECT 1 FROM app_daily_link l JOIN app_daily_item i ON i.id=l.item_id
          WHERE l.item_id=app_daily_session_action.item_id AND l.object_id=app_daily_session_action.session_id
            AND l.type='session' AND l.origin='created' AND i.completed_at IS NOT NULL)`).run(archived.archivedAt, itemId, sessionId);
      if (!marker.changes) throw new Error('关联会话待归档动作已变化。');
      return archived;
    });
  }

  clearSessionAction(itemId: string, sessionId: string): void {
    this.db.prepare('DELETE FROM app_daily_session_action WHERE item_id = ? AND session_id = ?').run(itemId, sessionId);
  }

  private queueSessionArchive(item: DailyItem): void {
    this.db.prepare(`INSERT INTO app_daily_session_action (item_id, session_id, action)
      SELECT item_id,object_id,'archive' FROM app_daily_link WHERE item_id=? AND type='session' AND origin='created'
      ON CONFLICT(item_id,session_id) DO UPDATE SET action = NULL`).run(item.id);
  }

  private queueSessionRestore(item: DailyItem): void {
    this.db.prepare('DELETE FROM app_daily_session_action WHERE item_id = ? AND archived_at IS NULL').run(item.id);
    this.db.prepare("UPDATE app_daily_session_action SET action = 'restore' WHERE item_id = ?").run(item.id);
  }

  getImage(id: string): DailyImage | null {
    const row = this.db.prepare('SELECT id, name, mime_type, bytes FROM app_daily_image WHERE id = ?').get(id);
    return row ? { id: String(row.id), name: String(row.name), mimeType: String(row.mime_type), bytes: Number(row.bytes) } : null;
  }

  saveImage(image: DailyImage, createdAt: string): void {
    this.db.prepare(
      'INSERT OR IGNORE INTO app_daily_image (id, name, mime_type, bytes, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(image.id, image.name, image.mimeType, image.bytes, createdAt);
  }

  resetForTest(): void {
    runInTransaction(this.db, () => this.db.exec('DELETE FROM app_daily_ignore; DELETE FROM app_daily_command; DELETE FROM app_daily_item; DELETE FROM app_daily_image;'));
  }

  private apply(input: DailyCommand | DailyLinkCommand, query?: DailyQuery): DailyItem[] {
    const now = this.now().toISOString();
    if (input.kind === 'claim' || input.kind === 'ignore' || input.kind === 'unlink') {
      if (!query) throw new DailyError('该操作仅限本机桌面。', 403);
      return this.link(input, query, now);
    }
    if (input.kind === 'create') {
      const start = this.nextPosition();
      return input.items.map((draft, index) => this.save({ ...this.validate(draft), id: randomUUID(), revision: 1,
        position: start + index, createdAt: now, completedAt: null, phase: { state: 'todo' } }));
    }
    const current = this.require(input.id, input.revision);
    const item = { ...current, revision: current.revision + 1 };
    switch (input.kind) {
      case 'edit': {
        const next: DailyItem = { ...item, ...this.validate(input.item) };
        if (input.memo !== undefined) {
          if (input.memo?.trim()) next.memo = input.memo;
          else delete next.memo;
        }
        return [this.save(next)];
      }
      case 'memo':
        if (input.memo?.trim()) item.memo = input.memo;
        else delete item.memo;
        return [this.save(item)];
      case 'park': {
        if (current.completedAt || current.phase.state !== 'doing') throw new DailyError('只能收起进行中的事项。', 409, current);
        const reason = input.reason?.trim();
        return [this.save({ ...item, phase: { state: 'parked', since: now, ...(reason ? { reason } : {}) } })];
      }
      case 'resume':
        if (current.completedAt || current.phase.state !== 'parked') throw new DailyError('只能继续已收起的事项。', 409, current);
        return [this.save({ ...item, phase: { state: 'doing' } })];
      case 'complete': {
        if (input.completed === !!current.completedAt) throw new DailyError('完成状态已变化。', 409, current);
        // 能核对时以真实运行为准；手机等不能查工作的入口只看阶段，待办从未开始，直接完成。
        const mayBeRunning = query ? query.running(item.id) !== false : current.phase.state !== 'todo';
        if (input.completed && !input.confirmRunning && mayBeRunning) {
          throw new DailyError('完成不会停止仍在进行的工作。', 409, current, 'DAILY_CONFIRM_RUNNING');
        }
        const saved = this.save({ ...item, completedAt: input.completed ? now : null });
        if (input.completed) this.queueSessionArchive(saved);
        else this.queueSessionRestore(saved);
        return [saved];
      }
      case 'sort': return [this.sort(item, input.date === undefined ? item.date : input.date, input.beforeId)];
      case 'delete':
        this.db.prepare('DELETE FROM app_daily_item WHERE id = ?').run(item.id);
        return [];
    }
  }
}
