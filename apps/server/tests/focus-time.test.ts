import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { FocusCycleService } from '../src/application/focus-cycle-service.js';
import { WorkbenchEvents } from '../src/application/workbench-events.js';
import { FOCUS_CYCLE_MIGRATION, FOCUS_TIME_MIGRATION, SqliteFocusCycleRepository } from '../src/storage/sqlite-focus-cycle-repository.js';

const minute = 60000;
function setup(t: TestContext, now: number) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(FOCUS_CYCLE_MIGRATION + FOCUS_TIME_MIGRATION);
  const service = new FocusCycleService(new SqliteFocusCycleRepository(db), () => new Set(), new WorkbenchEvents(), () => now);
  return { db, service, at(time: number) { now = time; } };
}

test('上线裁剪、午夜拆分、过点延长和关闭只统计倒计时，换区重分，重复读取无写入', t => {
  const midnight = Date.parse('2026-07-01T00:00:00Z');
  const { db, service, at } = setup(t, midnight - 2 * minute);
  const old = { phase: 'focus', startedAt: midnight - 10 * minute, endsAt: midnight + 20 * minute,
    minutes: { harvest: 10, focus: 30, rest: 5 }, lastPulledAt: midnight - 10 * minute };
  db.prepare(`INSERT INTO focus_cycle VALUES (1, 7, ?, '[]')`).run(JSON.stringify(old));
  service.initialize();
  at(midnight + 35 * minute);
  const before = service.statistics('UTC');
  assert.equal(before.running, null);
  assert.deepEqual(before.daily.slice(-2).map(day => day.segments), [
    [{ phase: 'focus', startedAt: midnight - 2 * minute, endedAt: midnight }],
    [{ phase: 'focus', startedAt: midnight, endedAt: midnight + 20 * minute }],
  ]);
  at(midnight + 40 * minute);
  service.execute({ action: 'extend', revision: 7 });
  const extended = service.statistics('UTC');
  assert.deepEqual(extended.daily, before.daily);
  assert.deepEqual(extended.running, { phase: 'focus', endsAt: midnight + 45 * minute });
  at(midnight + 42 * minute);
  service.execute({ action: 'disable', revision: 8 });
  service.initialize();
  db.exec('PRAGMA query_only=ON');
  const after = service.statistics('UTC');
  assert.deepEqual(after, service.statistics('UTC'));
  assert.equal(after.running, null);
  assert.equal(after.revision, 9);
  assert.deepEqual(after.daily.at(-1)?.segments.map(s => (s.endedAt - s.startedAt) / minute), [20, 2]);
  const shifted = service.statistics('Asia/Shanghai');
  assert.deepEqual(shifted.daily.at(-1)?.segments.map(s => (s.endedAt - s.startedAt) / minute), [22, 2]);
});

for (const [day, hours] of [['2026-03-08', 23], ['2026-11-01', 25]] as const) {
  test(`纽约 ${day} 按实际 ${hours} 小时切日并守恒毫秒`, t => {
    const start = Date.parse(`${day}T05:30:00.123Z`);
    const { service, at } = setup(t, start);
    service.initialize();
    service.execute({ action: 'setMinutes', revision: 1, phase: 'rest', minutes: 180 });
    service.execute({ action: 'enter', revision: 2, phase: 'rest' });
    at(start + 180 * minute);
    const snapshot = service.statistics('America/New_York');
    const today = snapshot.daily.at(-1)!;
    assert.equal(today.date, day);
    assert.equal(today.until - today.from, hours * 60 * minute);
    assert.equal(snapshot.running, null);
    assert.deepEqual(today.segments, [{ phase: 'rest', startedAt: start, endedAt: start + 180 * minute }]);
  });
}

test('窗口左端裁剪，缺失记录起点不可返回部分统计', t => {
  const from = Date.parse('2026-05-01T00:00:00Z');
  const { service, at, db } = setup(t, from - 100);
  service.initialize();
  at(from + 100);
  service.execute({ action: 'enter', phase: 'focus', revision: 1 });
  at(from + 150);
  service.execute({ action: 'disable', revision: 2 });
  at(Date.parse('2026-05-30T23:59:59Z'));
  const { daily } = service.statistics('UTC');
  assert.equal(daily.length, 30);
  assert.deepEqual(daily[0]?.segments, [
    { phase: 'harvest', startedAt: from, endedAt: from + 100 },
    { phase: 'focus', startedAt: from + 100, endedAt: from + 150 },
  ]);
  db.exec('DELETE FROM focus_time_meta');
  assert.throws(() => service.statistics('UTC'), /尚未初始化/);
  assert.throws(() => service.execute({ action: 'enable', revision: 3 }), /起点无效/);
});

test('时钟回拨后重叠部分只计一次，历史覆盖到此刻之后时不再推进当前阶段', t => {
  const start = Date.parse('2026-07-01T08:00:00Z');
  const { service, at } = setup(t, start);
  const today = () => service.statistics('UTC').daily.at(-1)!.segments
    .map(s => [s.phase, (s.startedAt - start) / minute, (s.endedAt - start) / minute]);
  service.initialize();
  service.execute({ action: 'enter', phase: 'focus', revision: 1 });
  at(start + 30 * minute);
  service.execute({ action: 'disable', revision: 2 });

  // 回拨到第 10 分钟后重新开始：历史已覆盖到第 30 分钟。
  at(start + 10 * minute);
  service.execute({ action: 'enable', revision: 3 });
  service.execute({ action: 'enter', phase: 'focus', revision: 4 });
  at(start + 20 * minute);
  assert.deepEqual(today(), [['focus', 0, 20]]);
  assert.equal(service.statistics('UTC').running, null);
  at(start + 35 * minute);
  assert.deepEqual(today(), [['focus', 0, 30], ['focus', 30, 35]]);
  assert.deepEqual(service.statistics('UTC').running, { phase: 'focus', endsAt: start + 50 * minute });

  // 再次回拨产生的短段完全落在已统计时间内，不得让后续时段倒退重计。
  at(start + 40 * minute);
  service.execute({ action: 'enter', phase: 'rest', revision: 5 });
  at(start + 12 * minute);
  service.execute({ action: 'enter', phase: 'rest', revision: 6 });
  at(start + 14 * minute);
  service.execute({ action: 'enter', phase: 'focus', revision: 7 });
  at(start + 45 * minute);
  assert.deepEqual(today(), [['focus', 0, 30], ['focus', 30, 40], ['focus', 40, 45]]);
});
