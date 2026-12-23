import { SqliteDailyWork } from '../../storage/sqlite-daily-work.js';
import { checkSchema } from '../validation.js';
import { readDailyReceipt } from './migration.js';
import type { TaskService } from '../../application/task-service.js';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { DailyItemSchema, dailyDate, validDailyDate, type DailyCommand, type DailyConvert, type DailyConvertReceipt, type DailyDraft, type DailyImage, type DailyItem, type DailyReferenceLabel, type DailyView } from '@multivac/contracts';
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
  constructor(message: string, readonly status = 400, readonly current?: DailyItem) { super(message); }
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

  reserveSession(id: string, revision: number) {
    return runInTransaction(this.db, () => {
      const item = this.require(id, revision);
      const existing = this.db.prepare(`SELECT object_id FROM app_daily_link WHERE item_id=? AND type='session'
        AND origin='created' ORDER BY linked_at,object_id LIMIT 1`).get(id);
      if (existing) return { item, sessionId: String(existing.object_id) };
      const sessionId = randomUUID();
      this.addCreatedLink(id, 'session', sessionId);
      return { item, sessionId };
    });
  }

  private save(item: DailyItem): DailyItem {
    this.db.prepare(`INSERT INTO app_daily_item (id,date,completed_at,position,data) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET date=excluded.date, completed_at=excluded.completed_at,
        position=excluded.position, data=excluded.data`).run(item.id, item.date, item.completedAt, item.position, JSON.stringify(item));
    return item;
  }

  private validate(input: DailyDraft): DailyDraft {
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

  private replay(id: string, fingerprint: string) {
    const saved = this.db.prepare('SELECT fingerprint, receipt FROM app_daily_command WHERE id = ?').get(id);
    if (!saved) return null;
    if (saved.fingerprint !== fingerprint) throw new DailyError('命令已用于其他操作。', 409);
    return readDailyReceipt(String(saved.receipt));
  }

  private record(id: string, fingerprint: string, items: DailyItem[], createdTaskId?: string) {
    const receipt = { items, ...(createdTaskId ? { createdTaskId } : {}) };
    this.db.prepare('INSERT INTO app_daily_command VALUES (?, ?, ?)').run(id, fingerprint, JSON.stringify(receipt));
    return receipt;
  }

  private requireConvertible(input: DailyConvert) {
    const item = this.require(input.id, input.revision);
    if (item.completedAt || this.db.prepare("SELECT 1 FROM app_daily_link WHERE item_id=? AND type='task'").get(input.id)) {
      throw new DailyError('只可转换未完成且未关联任务的事项。', 409, item);
    }
    if (item.projectId && item.projectId !== input.projectId) throw new DailyError('请沿用事项所属项目。', 409, item);
    return item;
  }

  private conversionReceipt(id: string, fingerprint: string): DailyConvertReceipt | null {
    const receipt = this.replay(id, fingerprint);
    if (!receipt) return null;
    if (!receipt.createdTaskId || receipt.items.length !== 1) throw new DailyError('任务创建结果无法核对。', 409);
    return { items: receipt.items, createdTaskId: receipt.createdTaskId };
  }

  convert(input: DailyConvert, tasks: Pick<TaskService, 'create'>) {
    const fingerprint = jsonSha256Fingerprint(['convert', input]);
    const replay = this.conversionReceipt(input.commandId, fingerprint);
    if (replay) return replay;
    const item = this.requireConvertible(input);
    const title = input.title.trim();
    if (!title) throw new DailyError('请输入任务标题。');
    const quote = item.source?.quote;
    const goal = quote && quote !== item.title ? `${item.title}\n\n原话：${quote}` : item.title;
    const taskCommandId = `daily-${jsonSha256Fingerprint([item.id, input.commandId])}`;
    tasks.create({ commandId: taskCommandId, title, goal, projectId: input.projectId }, undefined, undefined, task => {
      const current = this.requireConvertible(input);
      const converted = this.save({ ...current, projectId: input.projectId, phase: { state: 'doing' }, revision: current.revision + 1 });
      this.addCreatedLink(item.id, 'task', task.taskId);
      this.record(input.commandId, fingerprint, [converted], task.taskId);
    });
    const result = this.conversionReceipt(input.commandId, fingerprint);
    if (!result) throw new DailyError('任务创建结果无法核对。', 409);
    return result;
  }

  command(input: DailyCommand): { items: DailyItem[] } {
    return runInTransaction(this.db, () => {
      const fingerprint = jsonSha256Fingerprint(input);
      const replay = this.replay(input.commandId, fingerprint);
      return replay ? { items: replay.items } : this.record(input.commandId, fingerprint, this.apply(input));
    });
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
        WHERE item_id=? AND session_id=? AND action='archive'`).run(archived.archivedAt, itemId, sessionId);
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

  private apply(input: DailyCommand): DailyItem[] {
    const now = this.now().toISOString();
    if (input.kind === 'create') {
      const start = this.nextPosition();
      return input.items.map((draft, index) => this.save({ ...this.validate(draft), id: randomUUID(), revision: 1,
        position: start + index, createdAt: now, completedAt: null, phase: { state: 'todo' } }));
    }
    const current = this.require(input.id, input.revision);
    const item = { ...current, revision: current.revision + 1 };
    switch (input.kind) {
      case 'edit': return [this.save({ ...item, ...this.validate(input.item) })];
      case 'memo':
        if (input.memo?.trim()) item.memo = input.memo;
        else delete item.memo;
        return [this.save(item)];
      case 'complete': {
        const saved = this.save({ ...item, completedAt: input.completed ? item.completedAt ?? now : null });
        if (input.completed && !current.completedAt) this.queueSessionArchive(saved);
        if (!input.completed && current.completedAt) this.queueSessionRestore(saved);
        return [saved];
      }
      case 'sort': return [this.sort(item, input.date === undefined ? item.date : input.date, input.beforeId)];
      case 'delete':
        this.db.prepare('DELETE FROM app_daily_item WHERE id = ?').run(item.id);
        return [];
    }
  }
}
