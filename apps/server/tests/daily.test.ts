import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { DailyDraft } from '@multivac/contracts';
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
