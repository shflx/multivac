import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Check } from 'typebox/value';
import { DailyCommandSchema, type DailyDraft } from '@multivac/contracts';
import { DAILY_ONGOING_MIGRATION, migrateDailyItems } from '../src/modules/daily/migration.js';
import { DAILY_SESSION_MIGRATION, DAILY_MIGRATION, DailyError, DailyRepository } from '../src/modules/daily/repository.js';
import { allowsDevice as remoteRouteAllowed } from './fixtures/device-policy.js';

const draft: DailyDraft = { title: '会议', date: '2026-11-27', time: null, deadline: null, important: false, projectId: null, source: null };

function dailyDatabase() {
  const db = new DatabaseSync(':memory:');
  db.exec(DAILY_MIGRATION + DAILY_SESSION_MIGRATION + DAILY_ONGOING_MIGRATION);
  migrateDailyItems(db);
  db.exec("CREATE TABLE project(project_id TEXT PRIMARY KEY, deleted_at TEXT); INSERT INTO project(project_id) VALUES ('p')");
  return db;
}

test('日常按当前时区的日期查询，并保留原日期', () => {
  using db = dailyDatabase();
  let now = new Date('2026-11-26T15:59:59Z');
  const repo = new DailyRepository(db, () => now);
  repo.command({ kind: 'create', commandId: 'add', items: [draft, { ...draft, date: null }] });
  assert.equal(repo.list('today', 'Asia/Shanghai', 0, 50).total, 0);
  now = new Date('2026-11-26T16:00:00Z');
  assert.equal(repo.list('today', 'Asia/Shanghai', 0, 50).total, 1);
  assert.equal(repo.list('today', 'America/Los_Angeles', 0, 50).total, 0);
  assert.equal(repo.list('later', 'Asia/Shanghai', 0, 50).items[0]?.date, null);
  now = new Date('2026-11-27T16:00:00Z');
  assert.equal(repo.list('today', 'Asia/Shanghai', 0, 50).items[0]?.date, '2026-11-27');
  assert.equal(repo.list('doing', 'Asia/Shanghai', 0, 50).total, 0);
});

test('命令重放只写入一次，旧修订返回当前事项', () => {
  using db = dailyDatabase();
  const repo = new DailyRepository(db, () => new Date('2026-11-27T16:00:00Z'));
  const command = { kind: 'create', commandId: 'add', items: [draft] } as const;
  const create = { ...command, items: [...command.items] };
  const [item] = repo.command(create).items;
  assert.ok(item);
  assert.deepEqual(repo.command(create).items, [item]);
  assert.deepEqual(repo.command({ items: [{ ...draft }], commandId: 'add', kind: 'create' }).items, [item]);
  assert.equal(repo.list('today', 'UTC', 0, 50).total, 1);
  const [current] = repo.command({ kind: 'complete', commandId: 'done', id: item.id, revision: item.revision, completed: true, confirmRunning: true }).items;
  assert.equal(repo.list('done-today', 'Asia/Shanghai', 0, 50).total, 1);
  assert.throws(() => repo.command({ kind: 'edit', commandId: 'edit', id: item.id, revision: item.revision, item: draft }),
    error => error instanceof DailyError && error.status === 409 && error.current?.revision === current?.revision);
});

test('远程入口开放日常读写，拒绝打开工作区会话', () => {
  for (const method of ['GET', 'POST']) assert.equal(remoteRouteAllowed(method, '/api/daily'), true);
  assert.equal(remoteRouteAllowed('GET', '/api/daily/projects'), true);
  assert.equal(remoteRouteAllowed('POST', '/api/daily/projects'), false);
  for (const method of ['GET', 'POST']) assert.equal(remoteRouteAllowed(method, '/api/daily/session'), false);
});

test('拖动后保留新日期和完成前的顺序，取消完成后恢复视图归属', () => {
  using db = dailyDatabase();
  const repo = new DailyRepository(db, () => new Date('2026-11-26T12:00:00Z'));
  const [first, second] = repo.command({ kind: 'create', commandId: 'add', items: [draft, { ...draft, date: '2026-11-29' }] }).items;
  assert.ok(first && second);
  const [moved] = repo.command({ kind: 'sort', commandId: 'sort', id: second.id, revision: second.revision, date: first.date, beforeId: first.id }).items;
  assert.ok(moved);
  assert.equal(moved.date, first.date);
  assert.deepEqual(repo.list('later', 'UTC', 0, 50).items.map(value => value.id), [second.id, first.id]);
  const [done] = repo.command({ kind: 'complete', commandId: 'complete', id: moved.id, revision: moved.revision, completed: true, confirmRunning: true }).items;
  assert.ok(done);
  repo.command({ kind: 'complete', commandId: 'restore', id: done.id, revision: done.revision, completed: false });
  assert.deepEqual(repo.list('later', 'UTC', 0, 50).items.map(value => value.id), [second.id, first.id]);
});

test('只排序时保留各事项的原日期', () => {
  using db = dailyDatabase();
  const repo = new DailyRepository(db, () => new Date('2026-11-28T00:01:00Z'));
  const [first, second] = repo.command({ kind: 'create', commandId: 'add', items: [draft, { ...draft, date: '2026-11-26' }] }).items;
  assert.ok(first && second);
  repo.command({ kind: 'sort', commandId: 'sort', id: second.id, revision: second.revision, beforeId: first.id });
  assert.deepEqual(repo.list('today', 'UTC', 0, 50).items.map(item => [item.id, item.date]), [[second.id, second.date], [first.id, first.date]]);
});

test('便签独立保存原文，详情编辑、幂等重放和过期写入不会覆盖便签', () => {
  using db = dailyDatabase();
  const repo = new DailyRepository(db, () => new Date('2026-11-27T12:00:00Z'));
  const [item] = repo.command({ kind: 'create', commandId: 'add', items: [draft] }).items;
  assert.ok(item);
  const { id } = item;
  const memo = '  议题\n  核对时间  ';
  const command = { kind: 'memo', commandId: 'note', id, revision: 1, memo } as const;
  const receipt = repo.command(command);
  assert.deepEqual(receipt.items, [{ ...item, revision: 2, memo }]);
  const [edited] = repo.command({ kind: 'edit', commandId: 'edit', id, revision: 2, item: { ...draft, title: '例会' } }).items;
  assert.equal(edited?.memo, memo);
  const changed = repo.command({ ...command, commandId: 'change', revision: 3, memo: '确认参会人' }).items[0];
  assert.deepEqual(changed, { ...edited, memo: '确认参会人', revision: 4 });
  assert.deepEqual(repo.command(command), receipt);
  assert.deepEqual(repo.get(id), changed);
  assert.throws(() => repo.command({ ...command, commandId: 'stale' }), error => {
    assert.ok(error instanceof DailyError && error.status === 409);
    assert.deepEqual(error.current, changed);
    return true;
  });
  repo.command({ ...command, revision: 4, commandId: 'clear', memo: null });
  assert.deepEqual(repo.get(id), { ...item, title: '例会', revision: 5 });
  // edit 显式携带 memo 时与基础字段一同原子更新，只递增一次 revision；传 null 清空。
  const [atomic] = repo.command({ kind: 'edit', commandId: 'atomic', id, revision: 5, item: { ...draft, title: '例会改名', time: '14:00' }, memo: '合并保存的便签' }).items;
  assert.deepEqual(atomic, { ...item, title: '例会改名', time: '14:00', memo: '合并保存的便签', revision: 6 });
  const [atomicClear] = repo.command({ kind: 'edit', commandId: 'atomic-clear', id, revision: 6, item: { ...draft, title: '例会', time: null }, memo: null }).items;
  assert.deepEqual(atomicClear, { ...item, title: '例会', revision: 7 });
  assert.ok(!Check(DailyCommandSchema, { kind: 'create', commandId: 'old', items: [{ ...draft, kind: 'item' }] }));
  assert.ok(Check(DailyCommandSchema, { ...command, memo: '字'.repeat(10000) }));
  assert.ok(!Check(DailyCommandSchema, { ...command, memo: '字'.repeat(10001) }));
  assert.ok(!Check(DailyCommandSchema, { kind: 'edit', commandId: 'edit', id, revision: 5, item: { ...draft, memo } }));
});

test('今日分页前先列进行中，搁置不混入待办；同项目引用包含所有未完成阶段', () => {
  using db = dailyDatabase();
  const repo = new DailyRepository(db, () => new Date('2026-11-28T12:00:00Z'));
  const [todo, doing, parked] = repo.command({ kind: 'create', commandId: 'add',
    items: [draft.date, null, null].map(date => ({ ...draft, projectId: 'p', date })) }).items;
  assert.ok(todo && doing && parked);
  const setPhase = db.prepare("UPDATE app_daily_item SET data=json_set(data,'$.phase',json(?)) WHERE id=?");
  setPhase.run(JSON.stringify({ state: 'doing' }), doing.id);
  setPhase.run(JSON.stringify({ state: 'parked', since: parked.createdAt, reason: '等材料' }), parked.id);
  const page = repo.list('today', 'UTC', 0, 1);
  assert.deepEqual([page.total, page.nextOffset, page.items[0]?.id], [2, 1, doing.id]);
  assert.equal(repo.list('later', 'UTC', 0, 10).total, 0);
  assert.equal(repo.list('parked', 'UTC', 0, 10).items[0]?.id, parked.id);
  assert.deepEqual(repo.referenceCandidates('p').map(item => item.id), [todo.id, doing.id, parked.id]);
  assert.throws(() => repo.command({ kind: 'sort', commandId: 'sort', id: todo.id, revision: 1, beforeId: doing.id }), /排序目标/);
  repo.command({ kind: 'complete', commandId: 'done', id: doing.id, revision: 1, completed: true, confirmRunning: true });
  assert.deepEqual(repo.referenceCandidates('p').map(item => item.id), [todo.id, parked.id]);
});
