import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { dailyDate } from '@multivac/contracts';
import { DAILY_ONGOING_MIGRATION, migrateDailyItems } from '../src/modules/daily/migration.js';
import { DAILY_MIGRATION, DAILY_SESSION_MIGRATION } from '../src/modules/daily/repository.js';
import { jsonSha256Fingerprint } from '../src/modules/fingerprint.js';
import { DAILY_ONGOING_VERSION, SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';
import { runInTransaction } from '../src/storage/sqlite-transaction.js';

const createdAt = '2026-11-26T23:30:00.000Z';
const completedAt = '2026-11-28T11:00:00.000Z';
const image = { id: 'image', name: '截图.png', mimeType: 'image/png', bytes: 8 };
const old = { title: '排期', kind: 'bug', date: dailyDate(new Date(createdAt), Intl.DateTimeFormat().resolvedOptions().timeZone),
  time: null, deadline: { date: '2026-12-01', time: '15:00' }, important: true, projectId: 'project',
  source: { label: '原话', quote: '核实排期' }, images: [image], memo: '保留', position: 5, revision: 8,
  createdAt, completedAt: null, taskId: null };

function legacyStore(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'daily-upgrade-'));
  const path = join(root, 'store.sqlite');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new SqliteAssistantStore(path);
  store.daily.saveImage(image, createdAt);
  for (const id of ['sent', 'no-anchor']) {
    store.bindings.insertIfAbsent({ assistantSessionId: id, harness: 'pi', runtimeSessionId: id,
      runtimeSessionRef: join(root, `${id}.jsonl`), updatedAt: createdAt });
  }
  store.close();
  using db = new DatabaseSync(path);
  db.exec(`DROP TABLE app_daily_session_action; DROP TABLE app_daily_link; DROP TABLE app_daily_ignore;
    DROP TABLE app_daily_item; DELETE FROM schema_migrations WHERE version >= ${DAILY_ONGOING_VERSION};
    ${DAILY_MIGRATION} ${DAILY_SESSION_MIGRATION}
    CREATE INDEX app_daily_session ON app_daily_item(json_extract(data,'$.sessionId'));
    INSERT INTO assistant_command_receipt(command_id,assistant_id,kind,payload_fingerprint,dispatch_mode,phase,created_at,updated_at)
      SELECT assistant_id,assistant_id,'send','fingerprint','prompt','terminal',updated_at,updated_at FROM assistant_session_binding;
    INSERT INTO assistant_prompt_anchor(command_id,user_runtime_entry_id) VALUES ('sent','user');`);
  return { path, root };
}

function insert(db: DatabaseSync, id: string, patch: Record<string, unknown>) {
  const row = { ...old, id, ...patch };
  db.prepare('INSERT INTO app_daily_item VALUES (?,?,?,?,?,?)').run(id, row.kind, row.date, row.completedAt, row.position, JSON.stringify(row));
  return row;
}

test('旧库升级保留图片、非默认排期、已转任务和归档动作，只按用户锚点推进并备份旧库', t => {
  const { path, root } = legacyStore(t);
  const command = { kind: 'memo', commandId: 'history', id: 'converted', revision: 7, memo: old.memo } as const;
  {
    using db = new DatabaseSync(path);
    insert(db, 'default', { sessionId: 'reserved' });
    insert(db, 'planned', { date: '2026-12-02', sessionId: 'sent' });
    insert(db, 'timed', { time: '12:30', sessionId: 'no-anchor' });
    insert(db, 'plain', { kind: 'item' });
    insert(db, 'pending', { sessionId: 'later', completedAt });
    const converted = insert(db, 'converted', { completedAt, taskId: 'task', sessionId: 'archived' });
    db.prepare(`INSERT INTO app_daily_session_action VALUES ('converted','archived',NULL,?), ('pending','later','archive',NULL)`).run(completedAt);
    db.prepare('INSERT INTO app_daily_command VALUES (?,?,?)').run(command.commandId, jsonSha256Fingerprint(command), JSON.stringify({ items: [converted] }));
  }
  const store = new SqliteAssistantStore(path);
  try {
    const daily = store.daily;
    const { kind, taskId, ...fields } = old;
    assert.deepEqual(daily.get('default'), { ...fields, id: 'default', revision: 9, date: null, phase: { state: 'todo' } });
    assert.deepEqual(daily.getImage(image.id), image);
    assert.equal(daily.get('plain')?.date, old.date);
    assert.equal(daily.get('timed')?.date, old.date);
    assert.equal(daily.get('timed')?.time, '12:30');
    assert.equal(daily.get('timed')?.phase.state, 'todo');
    assert.equal(daily.get('planned')?.date, '2026-12-02');
    assert.deepEqual(daily.list('doing', 'UTC', 0, 50).items.map(item => item.id), ['planned']);
    assert.deepEqual(daily.list('done', 'UTC', 0, 50).items.map(item => item.phase.state), ['doing', 'todo']);
    assert.deepEqual(daily.pendingSessionActions(), [{ itemId: 'pending', sessionId: 'later', action: 'archive', archivedAt: null }]);
    assert.deepEqual(daily.command(command), { items: [{ ...fields, id: 'converted', completedAt, phase: { state: 'doing' } }] });
    assert.throws(() => daily.command({ ...command, memo: '冲突' }), /其他操作/);
    for (const id of ['converted', 'pending']) {
      const before = daily.get(id)!;
      daily.command({ ...command, id, commandId: `add-${id}`, memo: '归档', revision: 9 });
      assert.deepEqual(daily.get(id), { ...before, memo: '归档', revision: 10 });
      daily.command({ ...command, id, commandId: `clear-${id}`, memo: null, revision: 10 });
      assert.equal(daily.get(id)?.memo, undefined);
    }
    daily.command({ kind: 'complete', id: 'converted', commandId: 'undo', revision: 11, completed: false });
    assert.equal(daily.pendingSessionActions('converted')[0]?.archivedAt, completedAt);
    assert.equal(daily.get('converted')?.phase.state, 'doing');
  } finally { store.close(); }
  const backups = readdirSync(root).filter(name => name.endsWith('.bak'));
  assert.equal(backups.length, 1);
  using backup = new DatabaseSync(join(root, backups[0]!), { readOnly: true });
  assert.equal(backup.prepare("SELECT date FROM app_daily_item WHERE kind='bug' AND id='default'").get()?.date, old.date);
  using db = new DatabaseSync(path);
  assert.equal(db.prepare("SELECT linked_at FROM app_daily_link WHERE object_id='task'").get()?.linked_at, completedAt);
  assert.equal(db.prepare("DELETE FROM app_daily_link WHERE object_id='reserved'").run().changes, 1);
  const before = db.prepare('SELECT * FROM app_daily_item ORDER BY id').all();
  runInTransaction(db, () => { db.exec(DAILY_ONGOING_MIGRATION); migrateDailyItems(db); });
  assert.deepEqual(db.prepare('SELECT * FROM app_daily_item ORDER BY id').all(), before);
  assert.equal(db.prepare("SELECT 1 FROM app_daily_link WHERE object_id='reserved'").get(), undefined);
});

test('同一时刻的旧日期按注入时区辨认，带时间不清空', () => {
  for (const [zone, expected] of [['Asia/Shanghai', null], ['UTC', '2026-11-27']] as const) {
    using db = new DatabaseSync(':memory:');
    db.exec(DAILY_MIGRATION + DAILY_SESSION_MIGRATION + DAILY_ONGOING_MIGRATION);
    insert(db, 'default', { date: '2026-11-27' });
    insert(db, 'timed', { date: '2026-11-27', time: '00:00' });
    runInTransaction(db, () => migrateDailyItems(db, zone));
    assert.deepEqual(db.prepare('SELECT date FROM app_daily_item ORDER BY id').all().map(row => row.date), [expected, '2026-11-27']);
  }
});

for (const mismatch of [false, true]) test(`旧库${mismatch ? '动作错配' : '关联冲突'}报告 ID，整版回滚`, t => {
  const { path } = legacyStore(t);
  using db = new DatabaseSync(path);
  insert(db, 'first', { sessionId: 'shared' });
  if (mismatch) db.exec("INSERT INTO app_daily_session_action VALUES ('first','wrong','archive',NULL)");
  else insert(db, 'second', { sessionId: 'shared' });
  const before = db.prepare('SELECT * FROM app_daily_item ORDER BY id').all();
  const version = db.prepare('SELECT max(version) FROM schema_migrations').get();
  assert.throws(() => new SqliteAssistantStore(path), mismatch ? /first.*wrong/ : /shared.*first.*second/);
  assert.deepEqual(db.prepare('SELECT max(version) FROM schema_migrations').get(), version);
  assert.deepEqual(db.prepare('SELECT * FROM app_daily_item ORDER BY id').all(), before);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='app_daily_link'").get(), undefined);
});
