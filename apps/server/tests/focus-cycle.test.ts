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
  service.start();
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    service.stop(); store.close();
  }
  t.after(close);
  return { service, pending, pulls, close, at(time: number) { now = time; service.tick(); },
    time(time: number) { now = time; }, cycle: () => service.current().cycle };
}

test('默认处理，无窗口时恰好间隔五秒正常前进，跨五秒恢复；停止后不推进', t => {
  const { service, at, cycle, pending, pulls } = setup(t);
  assert.deepEqual(cycle(), { revision: 1, phase: 'harvest', startedAt: 0, endsAt: 600000,
    minutes: { harvest: 10, focus: 40, rest: 5 }, lastPulledAt: 0 });
  pending.add('after');
  at(595000); at(600000);
  assert.equal(cycle().phase, 'focus');
  at(2999999); at(3000000);
  assert.equal(cycle().phase, 'rest');
  at(3299999); at(3300000);
  assert.equal(cycle().phase, 'harvest');
  assert.deepEqual(service.current().captured, pending);
  at(3894999); at(3900000);
  assert.equal(cycle().phase, 'harvest');
  assert.deepEqual(pulls, [true, false, false, true, true]);
  service.stop(); at(9000000);
  assert.equal(cycle().revision, 5);
});

test('同态重置、连续延长与下轮时长；命令前先独立结算到期', t => {
  const { service, at, time, cycle } = setup(t);
  service.execute({ action: 'enter', phase: 'focus', revision: 1 });
  service.execute({ action: 'setMinutes', phase: 'focus', minutes: 30, revision: 2 });
  service.execute({ action: 'extend', revision: 3 });
  service.execute({ action: 'extend', revision: 4 });
  assert.deepEqual(cycle(), { revision: 5, phase: 'focus', startedAt: 0, endsAt: 3000000,
    minutes: { harvest: 10, focus: 30, rest: 5 }, lastPulledAt: 0 });
  at(2000);
  service.execute({ action: 'enter', phase: 'focus', revision: 5 });
  at(1801999); time(1802000);
  assert.throws(() => service.execute({ action: 'extend', revision: 6 }), { code: 'FOCUS_CONFLICT' });
  assert.equal(cycle().phase, 'rest');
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

test('旧库迁移备份；重启不补走，不提前拉取，关闭持久化', t => {
  const dir = mkdtempSync(join(tmpdir(), 'focus-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, 'db');
  new SqliteAssistantStore(path).close();
  const db = new DatabaseSync(path);
  db.exec('DROP TABLE focus_cycle; DELETE FROM schema_migrations WHERE version=(SELECT MAX(version) FROM schema_migrations)');
  db.close();
  const first = setup(t, path);
  assert.equal(readdirSync(dir).filter(name => name.endsWith('.bak')).length, 1);
  first.pending.add('saved'); first.service.execute({ action: 'enter', phase: 'harvest', revision: 1 });
  first.service.execute({ action: 'enter', phase: 'focus', revision: 2 });
  first.at(1200000); first.close();
  const resumed = setup(t, path, 1800000);
  assert.deepEqual(resumed.service.current().captured, first.pending);
  assert.equal(resumed.cycle().phase, 'focus');
  assert.deepEqual(resumed.pulls, []); resumed.close();
  const expired = setup(t, path, 3000000);
  assert.equal(expired.cycle().phase, 'harvest');
  expired.service.execute({ action: 'disable', revision: 4 }); expired.close();
  assert.equal(setup(t, path, 9999999).cycle().phase, 'off');
});
