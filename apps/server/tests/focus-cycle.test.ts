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
  return { service, pending, pulls, close, at(time: number) { now = time; }, cycle: () => service.current().cycle };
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
  db.exec('DROP TABLE focus_cycle; DELETE FROM schema_migrations WHERE version>=(SELECT MAX(version)-1 FROM schema_migrations)');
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
