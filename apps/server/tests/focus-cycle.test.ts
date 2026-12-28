import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { FocusCycleService } from '../src/application/focus-cycle-service.js';
import { WorkbenchEvents } from '../src/application/workbench-events.js';
import { SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';

function setup(t: TestContext, path = ':memory:', now = 0) {
  const store = new SqliteAssistantStore(path);
  const events = new WorkbenchEvents();
  const pulls: boolean[] = [];
  events.subscribe(event => { if (event.type === 'focus-cycle.changed') pulls.push(event.pulled); });
  const pending = new Set(['before']);
  const service = new FocusCycleService(store.focusCycle, () => pending, events, () => now);
  service.initialize();
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    store.close();
  }
  t.after(close);
  return { store, service, pending, pulls, close, at(time: number) { now = time; }, cycle: () => service.current().cycle };
}

test('默认处理；到点后停在当前阶段，确认才进入下一阶段并完整计时', t => {
  const { service, at, cycle, pending, pulls } = setup(t);
  const first = { revision: 1, phase: 'harvest', startedAt: 0, endsAt: 600000,
    minutes: { harvest: 10, focus: 40, rest: 5 }, lastPulledAt: 0 };
  assert.deepEqual(cycle(), first);
  pending.add('after');
  at(9000000);
  assert.deepEqual(cycle(), first);
  service.execute({ action: 'enter', phase: 'focus', revision: 1 });
  assert.deepEqual(cycle(), { ...first, revision: 2, phase: 'focus', startedAt: 9000000, endsAt: 11400000 });
  assert.equal(service.current().captured.has('after'), false);
  at(20000000);
  service.execute({ action: 'pull', revision: 2 });
  assert.deepEqual([cycle().phase, service.current().captured], ['focus', pending]);
  service.execute({ action: 'disable', revision: 3 });
  assert.equal(cycle().phase, 'off');
  assert.deepEqual(pulls, [true, false, true, true]);
});

test('同态重置、连续延长与下轮时长；到点后延长从当下起算', t => {
  const { service, at, cycle } = setup(t);
  service.execute({ action: 'enter', phase: 'focus', revision: 1 });
  service.execute({ action: 'setMinutes', phase: 'focus', minutes: 30, revision: 2 });
  service.execute({ action: 'extend', revision: 3 });
  service.execute({ action: 'extend', revision: 4 });
  const extended = { revision: 5, phase: 'focus', startedAt: 0, endsAt: 3000000,
    minutes: { harvest: 10, focus: 30, rest: 5 }, lastPulledAt: 0 };
  assert.deepEqual(cycle(), extended);
  at(2000);
  service.execute({ action: 'enter', phase: 'focus', revision: 5 });
  assert.deepEqual(cycle(), { ...extended, revision: 6, startedAt: 2000, endsAt: 1802000 });
  at(1802000);
  service.execute({ action: 'extend', revision: 6 });
  assert.deepEqual(cycle(), { ...extended, revision: 7, startedAt: 1802000, endsAt: 2102000 });
});

test('空拉取和重放冲突，失败不变更状态或发事件，关闭及重开捕获', t => {
  const { service, pending, pulls } = setup(t);
  const original = service.current();
  const pull = () => service.execute({ action: 'pull', revision: 1 });
  assert.throws(pull, { code: 'FOCUS_CONFLICT' });
  pending.add('');
  assert.throws(pull, /身份无效/);
  assert.deepEqual(service.current(), original);
  pending.delete(''); pending.add('next');
  assert.deepEqual(pull(), { revision: 2 });
  assert.throws(pull, { code: 'FOCUS_CONFLICT' });
  pending.add('off'); service.execute({ action: 'disable', revision: 2 });
  assert.deepEqual(service.current().captured, pending);
  pending.add('live'); service.execute({ action: 'enable', revision: 3 });
  assert.deepEqual(service.current().captured, pending);
  assert.deepEqual(pulls, [true, true, true, true]);
});

test('旧库迁移备份；重启后未到点继续、已到点仍停在原阶段，不提前拉取，关闭持久化', t => {
  const dir = mkdtempSync(join(tmpdir(), 'focus-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, 'db');
  new SqliteAssistantStore(path).close();
  const db = new DatabaseSync(path);
  db.exec('DROP TABLE focus_time_meta; DROP TABLE focus_time_segment; DROP TABLE focus_cycle; DELETE FROM schema_migrations WHERE version>=87');
  db.close();
  const first = setup(t, path);
  assert.equal(readdirSync(dir).filter(name => name.endsWith('.bak')).length, 1);
  first.pending.add('saved'); first.service.execute({ action: 'enter', phase: 'harvest', revision: 1 });
  first.service.execute({ action: 'enter', phase: 'focus', revision: 2 });
  first.at(1200000); first.close();
  const resumed = setup(t, path, 1800000);
  assert.deepEqual(resumed.service.current().captured, first.pending);
  assert.equal(resumed.cycle().phase, 'focus');
  assert.deepEqual(resumed.pulls, []);
  const saved = resumed.cycle(); resumed.close();
  const expired = setup(t, path, 3000000);
  assert.deepEqual(expired.cycle(), saved); assert.deepEqual(expired.pulls, []);
  expired.service.execute({ action: 'disable', revision: 3 }); expired.close();
  assert.equal(setup(t, path, 9999999).cycle().phase, 'off');
});

function persisted(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'focus-time-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, 'db');
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  const history = () => db.prepare('SELECT * FROM focus_time_segment ORDER BY closed_revision').all().map(row => Object.values(row));
  return { path, db, history };
}

test('重入、恰到点和过点延长分别关段；偏好、拉取、提前延长、关闭期间不新增时段', t => {
  const { path, history } = persisted(t);
  const { service, at, pending, store } = setup(t, path);
  service.execute({ action: 'enter', phase: 'harvest', revision: 1 });
  at(100);
  service.execute({ action: 'extend', revision: 2 });
  at(200);
  service.execute({ action: 'enter', phase: 'focus', revision: 3 });
  at(300);
  service.execute({ action: 'enter', phase: 'focus', revision: 4 });
  assert.throws(() => service.execute({ action: 'disable', revision: 4 }), { code: 'FOCUS_CONFLICT' });
  at(2400300);
  service.execute({ action: 'extend', revision: 5 });
  at(3000300);
  pending.add('late');
  service.execute({ action: 'pull', revision: 6 });
  service.execute({ action: 'setMinutes', phase: 'rest', minutes: 10, revision: 7 });
  service.execute({ action: 'extend', revision: 8 });
  at(3000400);
  service.execute({ action: 'enter', phase: 'rest', revision: 9 });
  at(3000500);
  service.execute({ action: 'disable', revision: 10 });
  at(4000000);
  service.execute({ action: 'setMinutes', phase: 'rest', minutes: 5, revision: 11 });
  service.execute({ action: 'enable', revision: 12 });
  at(5000000);
  service.execute({ action: 'disable', revision: 13 });
  assert.deepEqual(history(), [
    [4, 'harvest', 0, 200], [5, 'focus', 200, 300], [6, 'focus', 300, 2400300], [9, 'focus', 2400300, 2700300],
    [10, 'focus', 3000300, 3000400], [11, 'rest', 3000400, 3000500], [14, 'harvest', 4000000, 4600000],
  ]);
  store.resetTasksForTest();
  service.initialize();
  at(5000100);
  service.execute({ action: 'disable', revision: 1 });
  assert.deepEqual(history(), [[2, 'harvest', 5000000, 5000100]]);
});

test('历史写失败回滚循环与捕获，不发布变化；原版本可重试一次', t => {
  const { path, history, db } = persisted(t);
  const { service, at, pending, pulls } = setup(t, path);
  const before = service.current();
  pending.add('new');
  at(1000);
  const disable = () => service.execute({ action: 'disable', revision: 1 });
  db.exec(`CREATE TRIGGER fail BEFORE INSERT ON focus_time_segment BEGIN SELECT RAISE(ABORT, '写失败'); END`);
  assert.throws(disable, /写失败/);
  assert.deepEqual(service.current(), before);
  assert.deepEqual(pulls, [true]);
  assert.deepEqual(history(), []);
  db.exec('DROP TRIGGER fail');
  disable();
  assert.throws(disable, { code: 'FOCUS_CONFLICT' });
  assert.deepEqual(history(), [[2, 'harvest', 0, 1000]]);
});

for (const state of ['运行中', '已到点', '关闭']) {
  test(`旧库${state}升级只计首次初始化后的尾段，重启不移动起点`, t => {
    const { path, db, history } = persisted(t);
    const old = setup(t, path);
    if (state === '关闭') old.service.execute({ action: 'disable', revision: 1 });
    const before = old.service.current();
    old.close();
    db.exec('DROP TABLE focus_time_meta; DROP TABLE focus_time_segment; DELETE FROM schema_migrations WHERE version>=89');
    const start = state === '已到点' ? 700000 : 500000;
    const upgraded = setup(t, path, start);
    assert.deepEqual(upgraded.service.current(), before);
    assert.deepEqual(upgraded.pulls, []);
    upgraded.close();
    const resumed = setup(t, path, 900000);
    assert.equal(db.prepare('SELECT started_at FROM focus_time_meta').get()?.started_at, start);
    if (state === '关闭') resumed.service.execute({ action: 'enable', revision: 2 });
    else resumed.service.execute({ action: 'disable', revision: 1 });
    assert.deepEqual(history(), state === '运行中' ? [[2, 'harvest', start, 600000]] : []);
  });
}
