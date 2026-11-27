import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { dailyDate, validDailyDate, type DailyCommand, type DailyDraft, type DailyItem, type DailyView } from '@multivac/contracts';
import { jsonSha256Fingerprint } from '../fingerprint.js';
import { runInTransaction } from '../../storage/sqlite-transaction.js';

export class DailyError extends Error {
  constructor(message: string, readonly status = 400, readonly current?: DailyItem) { super(message); }
}

const membership: Record<DailyView, string> = {
  today: "completed_at IS NULL AND kind = 'item' AND date <= ?",
  later: "completed_at IS NULL AND kind = 'item' AND (date > ? OR date IS NULL)",
  done: 'completed_at IS NOT NULL',
  'done-today': 'completed_at IS NOT NULL AND daily_local_day(completed_at, ?) = ?',
  bugs: "completed_at IS NULL AND kind = 'bug'",
};

export class DailyRepository {
  constructor(private readonly db: DatabaseSync, private readonly now = () => new Date()) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS app_daily_item (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, date TEXT, completed_at TEXT,
        position INTEGER NOT NULL, data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS app_daily_view ON app_daily_item (completed_at, kind, date, position);
      CREATE TABLE IF NOT EXISTS app_daily_command (
        id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, receipt TEXT NOT NULL
      );
    `);
    db.function('daily_local_day', { deterministic: true }, (at, zone) => dailyDate(new Date(String(at)), String(zone)));
  }

  list(view: DailyView, zone: string, offset: number, limit: number) {
    let today: string;
    try { today = dailyDate(this.now(), zone); }
    catch { throw new DailyError('时区无效。'); }
    const args = view === 'done-today' ? [zone, today] : view === 'later' || view === 'today' ? [today] : [];
    const where = membership[view];
    const order = view === 'done' || view === 'done-today' ? 'completed_at DESC, id' : 'position, id';
    const total = Number(this.db.prepare(`SELECT count(*) AS total FROM app_daily_item WHERE ${where}`).get(...args)?.total);
    const items = this.db.prepare(`SELECT data FROM app_daily_item WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .all(...args, limit, offset).map(row => JSON.parse(String(row.data)) as DailyItem);
    return { items, total, nextOffset: offset + items.length < total ? offset + items.length : null };
  }

  require(id: string, revision: number): DailyItem {
    const row = this.db.prepare('SELECT data FROM app_daily_item WHERE id = ?').get(id);
    if (!row) throw new DailyError('事项不存在。', 404);
    const item = JSON.parse(String(row.data)) as DailyItem;
    if (item.revision !== revision) throw new DailyError('事项已更新，请核对最新内容。', 409, item);
    return item;
  }

  private save(item: DailyItem): DailyItem {
    this.db.prepare(`INSERT INTO app_daily_item VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, date=excluded.date, completed_at=excluded.completed_at,
        position=excluded.position, data=excluded.data`).run(item.id, item.kind, item.date, item.completedAt, item.position, JSON.stringify(item));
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
    if (!beforeId || beforeId === item.id) return this.save({ ...item, date, position: beforeId ? item.position : this.nextPosition() });
    const rows = this.db.prepare(`SELECT data FROM app_daily_item WHERE id != ? AND completed_at IS NULL AND kind = ? AND date IS ?
      ORDER BY position, id`).all(item.id, item.kind, date).map(row => JSON.parse(String(row.data)) as DailyItem);
    const index = rows.findIndex(row => row.id === beforeId);
    if (index < 0) throw new DailyError('排序目标已变化，请重试。', 409);
    rows.splice(index, 0, { ...item, date });
    const start = this.nextPosition();
    const sorted = rows.map((row, index) => this.save({ ...row, position: start + index, revision: row.id === item.id ? row.revision : row.revision + 1 }));
    return sorted[index]!;
  }

  command(input: DailyCommand): { items: DailyItem[] } {
    return runInTransaction(this.db, () => {
      const fingerprint = jsonSha256Fingerprint(input);
      const replay = this.db.prepare('SELECT fingerprint, receipt FROM app_daily_command WHERE id = ?').get(input.commandId);
      if (replay) {
        if (replay.fingerprint !== fingerprint) throw new DailyError('命令已用于其他操作。', 409);
        return JSON.parse(String(replay.receipt)) as { items: DailyItem[] };
      }
      const items = this.apply(input);
      const receipt = { items };
      this.db.prepare('INSERT INTO app_daily_command VALUES (?, ?, ?)').run(input.commandId, fingerprint, JSON.stringify(receipt));
      return receipt;
    });
  }

  private apply(input: DailyCommand): DailyItem[] {
    const now = this.now().toISOString();
    if (input.kind === 'create') {
      const start = this.nextPosition();
      return input.items.map((draft, index) => this.save({ ...this.validate(draft), id: randomUUID(), revision: 1,
        position: start + index, createdAt: now, completedAt: null, taskId: null }));
    }
    const current = this.require(input.id, input.revision);
    if (current.taskId && input.kind !== 'delete') throw new DailyError('该 bug 已转成任务。', 409, current);
    const item = { ...current, revision: current.revision + 1 };
    switch (input.kind) {
      case 'edit': return [this.save({ ...item, ...this.validate(input.item) })];
      case 'complete': return [this.save({ ...item, completedAt: input.completed ? item.completedAt ?? now : null })];
      case 'sort': return [this.sort(item, input.date, input.beforeId)];
      case 'delete':
        this.db.prepare('DELETE FROM app_daily_item WHERE id = ?').run(item.id);
        return [];
    }
  }
}
