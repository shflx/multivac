import type { DatabaseSync } from 'node:sqlite';
import { Type } from 'typebox';
import { dailyDate, DailyItemSchema, type DailyItem } from '@multivac/contracts';
import { checkSchema } from '../validation.js';

const id = Type.String({ minLength: 1, maxLength: 128 });
const LegacyItem = Type.Object({
  ...Type.Omit(DailyItemSchema, ['phase']).properties,
  kind: Type.Enum(['item', 'bug']), sessionId: Type.Optional(id), taskId: Type.Union([id, Type.Null()]),
}, { additionalProperties: false });
const StoredReceipt = Type.Object({
  items: Type.Array(Type.Union([DailyItemSchema, LegacyItem])), createdTaskId: Type.Optional(id), createdSessionId: Type.Optional(id),
});

// 旧回执是历史快照，不联查当前关联，也不能把旧的单值身份带入基础事项。
export function readDailyReceipt(json: string) {
  const receipt: unknown = JSON.parse(json);
  if (!checkSchema(StoredReceipt, receipt)) throw new Error('日常命令回执无效。');
  const items = receipt.items.map((item): DailyItem => {
    if ('phase' in item) return item;
    const { kind, sessionId, taskId, ...snapshot } = item;
    return { ...snapshot, phase: { state: taskId ? 'doing' : 'todo' } };
  });
  const first = receipt.items[0];
  const createdTaskId = receipt.createdTaskId ?? (first && 'taskId' in first ? first.taskId : null);
  return { items, createdTaskId, createdSessionId: receipt.createdSessionId };
}

export const DAILY_ONGOING_MIGRATION = `
  CREATE TABLE IF NOT EXISTS app_daily_link (
    type TEXT NOT NULL CHECK(type IN ('session','task','terminal')), object_id TEXT NOT NULL,
    item_id TEXT NOT NULL REFERENCES app_daily_item(id) ON DELETE CASCADE,
    origin TEXT NOT NULL CHECK(origin IN ('created','claimed')), linked_at TEXT NOT NULL,
    PRIMARY KEY(type, object_id)
  );
  CREATE INDEX IF NOT EXISTS app_daily_links_by_item ON app_daily_link(item_id);
  CREATE TABLE IF NOT EXISTS app_daily_ignore (
    type TEXT NOT NULL CHECK(type IN ('session','task','terminal')), object_id TEXT NOT NULL,
    ignored_at TEXT NOT NULL, PRIMARY KEY(type, object_id)
  );
`;

/** 只在版本迁移的写事务内调用。预占会话可能还没有注册行，不能通过注册表筛掉。 */
export function migrateDailyItems(db: DatabaseSync, zone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  if (db.prepare("SELECT 1 FROM pragma_table_info('app_daily_item') WHERE name='kind'").get()) {
    db.exec(`DROP INDEX IF EXISTS app_daily_session; DROP INDEX IF EXISTS app_daily_view;
      ALTER TABLE app_daily_item DROP COLUMN kind;`);
  }
  const countLinks = () => Number(db.prepare('SELECT count(*) AS n FROM app_daily_link').get()?.n);
  let expected = countLinks();
  function link(type: 'session' | 'task', target: string, itemId: string, at: string) {
    if (db.prepare('SELECT 1 FROM app_daily_ignore WHERE type=? AND object_id=?').get(type, target)) {
      throw new Error(`日常关联与忽略冲突 ${type}:${target}，事项 ${itemId}`);
    }
    const owner = db.prepare('SELECT item_id, origin FROM app_daily_link WHERE type=? AND object_id=?').get(type, target);
    if (owner?.item_id === itemId && owner.origin === 'created') return;
    if (owner) throw new Error(`日常关联冲突 ${type}:${target}，事项 ${owner.item_id} 与 ${itemId}`);
    db.prepare("INSERT INTO app_daily_link VALUES (?, ?, ?, 'created', ?)").run(type, target, itemId, at);
    expected++;
  }
  const rows = db.prepare("SELECT * FROM app_daily_item WHERE json_type(data,'$.phase') IS NULL").all();
  for (const row of rows) {
    const old: unknown = JSON.parse(String(row.data));
    if (!checkSchema(LegacyItem, old) || old.id !== row.id || old.completedAt !== row.completed_at || old.position !== row.position || old.date !== row.date) {
      throw new Error(`日常事项数据不一致：${row.id}`);
    }
    const { kind, sessionId, taskId, ...snapshot } = old;
    if (sessionId) link('session', sessionId, old.id, old.createdAt);
    if (taskId) link('task', taskId, old.id, old.completedAt ?? old.createdAt);
    const sent = sessionId && db.prepare(`SELECT 1 FROM assistant_command_receipt r
      JOIN assistant_prompt_anchor a ON a.command_id=r.command_id
      WHERE r.assistant_id=? AND r.kind='send' AND r.dispatch_mode='prompt' AND a.user_runtime_entry_id IS NOT NULL LIMIT 1`).get(sessionId);
    const defaultDate = kind === 'bug' && old.time === null && old.date === dailyDate(new Date(old.createdAt), zone);
    const item: DailyItem = { ...snapshot, revision: old.revision + 1, date: defaultDate ? null : old.date,
      phase: { state: sent || (old.completedAt && taskId) ? 'doing' : 'todo' } };
    const saved = db.prepare(`UPDATE app_daily_item SET data=?, date=? WHERE id=?
      RETURNING json_extract(data,'$.images') AS images, completed_at`).get(JSON.stringify(item), item.date, item.id);
    if (!saved || saved.completed_at !== old.completedAt || saved.images !== (old.images ? JSON.stringify(old.images) : null)) {
      throw new Error(`日常事项迁移核对失败：${item.id}`);
    }
  }
  const mismatch = db.prepare(`SELECT item_id, session_id FROM app_daily_session_action a WHERE NOT EXISTS (
    SELECT 1 FROM app_daily_link l WHERE l.type='session' AND l.object_id=a.session_id AND l.item_id=a.item_id AND l.origin='created')`).get();
  if (mismatch) throw new Error(`日常动作错配：${mismatch.item_id} / ${mismatch.session_id}`);
  if (db.prepare("SELECT 1 FROM pragma_table_info('app_daily_session_action') WHERE name='session_id' AND pk=0").get()) {
    db.exec(`CREATE TABLE app_daily_session_action_new (
      item_id TEXT NOT NULL REFERENCES app_daily_item(id) ON DELETE CASCADE, session_id TEXT NOT NULL,
      action TEXT CHECK(action IN ('archive','restore')), archived_at TEXT, PRIMARY KEY(item_id,session_id)
    );
    INSERT INTO app_daily_session_action_new SELECT item_id, session_id, action, archived_at FROM app_daily_session_action;`);
    if (!db.prepare(`SELECT 1 WHERE (SELECT count(*) FROM app_daily_session_action_new) =
      (SELECT count(*) FROM app_daily_session_action)`).get()) throw new Error('日常会话动作数量不一致。');
    db.exec(`DROP TABLE app_daily_session_action; ALTER TABLE app_daily_session_action_new RENAME TO app_daily_session_action;`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS app_daily_session_pending ON app_daily_session_action(item_id,session_id) WHERE action IS NOT NULL;
    CREATE INDEX IF NOT EXISTS app_daily_view ON app_daily_item(completed_at,json_extract(data,'$.phase.state'),date,position,id);
    CREATE INDEX IF NOT EXISTS app_daily_done ON app_daily_item(completed_at DESC,id);`);
  if (countLinks() !== expected || db.prepare('PRAGMA foreign_key_check(app_daily_link)').get()
    || db.prepare('PRAGMA foreign_key_check(app_daily_session_action)').get()) throw new Error('日常关联迁移核对失败。');
}
