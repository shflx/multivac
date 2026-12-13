import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Check } from 'typebox/value';
import { DailyCommandSchema, type DailyDraft } from '@multivac/contracts';
import { DAILY_MIGRATION, DailyError, DailyRepository } from '../src/modules/daily/repository.js';
import { remoteRouteAllowed } from '../src/adapters/http/remote-policy.js';

const draft: DailyDraft = { kind: 'item', title: '会议', date: '2026-11-27', time: null, deadline: null, important: false, projectId: null, source: null };

test('日常按当前时区的日期查询，并保留原日期', () => {
  using db = new DatabaseSync(':memory:');
  db.exec(DAILY_MIGRATION);
  let now = new Date('2026-11-26T15:59:59Z');
  const repo = new DailyRepository(db, () => now);
  repo.command({ kind: 'create', commandId: 'add', items: [draft, { ...draft, date: null }, { ...draft, kind: 'bug' }] });
  assert.equal(repo.list('today', 'Asia/Shanghai', 0, 50).total, 0);
  now = new Date('2026-11-26T16:00:00Z');
  assert.equal(repo.list('today', 'Asia/Shanghai', 0, 50).total, 1);
  assert.equal(repo.list('today', 'America/Los_Angeles', 0, 50).total, 0);
  assert.equal(repo.list('later', 'Asia/Shanghai', 0, 50).items[0]?.date, null);
  now = new Date('2026-11-27T16:00:00Z');
  assert.equal(repo.list('today', 'Asia/Shanghai', 0, 50).items[0]?.date, '2026-11-27');
  assert.equal(repo.list('bugs', 'Asia/Shanghai', 0, 50).total, 1);
});

test('命令重放只写入一次，旧修订返回当前事项', () => {
  using db = new DatabaseSync(':memory:');
  db.exec(DAILY_MIGRATION);
  const repo = new DailyRepository(db, () => new Date('2026-11-27T16:00:00Z'));
  const command = { kind: 'create', commandId: 'add', items: [draft] } as const;
  const create = { ...command, items: [...command.items] };
  const [item] = repo.command(create).items;
  assert.ok(item);
  assert.deepEqual(repo.command(create).items, [item]);
  assert.equal(repo.list('today', 'UTC', 0, 50).total, 1);
  const [current] = repo.command({ kind: 'complete', commandId: 'done', id: item.id, revision: item.revision, completed: true }).items;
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
  using db = new DatabaseSync(':memory:');
  db.exec(DAILY_MIGRATION);
  const repo = new DailyRepository(db, () => new Date('2026-11-26T12:00:00Z'));
  const [first, second] = repo.command({ kind: 'create', commandId: 'add', items: [draft, { ...draft, date: '2026-11-29' }] }).items;
  assert.ok(first && second);
  const [moved] = repo.command({ kind: 'sort', commandId: 'sort', id: second.id, revision: second.revision, date: first.date, beforeId: first.id }).items;
  assert.ok(moved);
  assert.equal(moved.date, first.date);
  assert.deepEqual(repo.list('later', 'UTC', 0, 50).items.map(value => value.id), [second.id, first.id]);
  const [done] = repo.command({ kind: 'complete', commandId: 'complete', id: moved.id, revision: moved.revision, completed: true }).items;
  assert.ok(done);
  repo.command({ kind: 'complete', commandId: 'restore', id: done.id, revision: done.revision, completed: false });
  assert.deepEqual(repo.list('later', 'UTC', 0, 50).items.map(value => value.id), [second.id, first.id]);
});

test('只排序时保留各事项的原日期', () => {
  using db = new DatabaseSync(':memory:');
  db.exec(DAILY_MIGRATION);
  const repo = new DailyRepository(db, () => new Date('2026-11-28T00:01:00Z'));
  const [first, second] = repo.command({ kind: 'create', commandId: 'add', items: [draft, { ...draft, date: '2026-11-26' }] }).items;
  assert.ok(first && second);
  repo.command({ kind: 'sort', commandId: 'sort', id: second.id, revision: second.revision, beforeId: first.id });
  assert.deepEqual(repo.list('today', 'UTC', 0, 50).items.map(item => [item.id, item.date]), [[second.id, second.date], [first.id, first.date]]);
});

test('便签独立保存原文，详情编辑、幂等重放和过期写入不会覆盖便签', () => {
  using db = new DatabaseSync(':memory:');
  db.exec(DAILY_MIGRATION);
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
  assert.ok(Check(DailyCommandSchema, { ...command, memo: '字'.repeat(10000) }));
  assert.ok(!Check(DailyCommandSchema, { ...command, memo: '字'.repeat(10001) }));
  assert.ok(!Check(DailyCommandSchema, { kind: 'edit', commandId: 'edit', id, revision: 5, item: { ...draft, memo } }));
});

test('旧版已完成、已转任务的事项可添加和清空便签，不影响状态与关联', () => {
  using db = new DatabaseSync(':memory:');
  db.exec(DAILY_MIGRATION);
  const repo = new DailyRepository(db, () => new Date('2026-11-27T12:00:00Z'));
  for (const taskId of [null, 'task']) {
    const id = taskId ?? 'done';
    const old = { ...draft, kind: taskId ? 'bug' : 'item', id, taskId, sessionId: 'session', position: 5, revision: 8,
      createdAt: '2026-11-27T10:00:00Z', completedAt: '2026-11-27T11:00:00Z' };
    db.prepare('INSERT INTO app_daily_item VALUES (?, ?, ?, ?, ?, ?)').run(id, old.kind, old.date, old.completedAt, old.position, JSON.stringify(old));
    assert.deepEqual(repo.get(id), old);
    repo.command({ kind: 'memo', id, commandId: `add-${id}`, revision: 8, memo: '归档' });
    assert.deepEqual(repo.get(id), { ...old, revision: 9, memo: '归档' });
    repo.command({ kind: 'memo', id, commandId: `remove-${id}`, revision: 9, memo: ' \n ' });
    assert.deepEqual(repo.get(id), { ...old, revision: 10 });
  }
});
