import assert from 'node:assert/strict';
import test from 'node:test';
import { Check } from 'typebox/value';
import { FocusTimeStatisticsSchema, FocusSegmentSchema, FocusCycleSchema, FocusControlSchema, InboxPullSchema, InboxViewQuerySchema, WorkbenchEventSchema } from '../src/index.js';

test('循环计时与关闭互斥，分钟和拉取命令严格校验', () => {
  const off = { revision: 1, phase: 'off', minutes: { harvest: 10, focus: 40, rest: 5 }, lastPulledAt: 0 };
  assert.ok(Check(FocusCycleSchema, off));
  assert.ok(!Check(FocusCycleSchema, { ...off, endsAt: 10 }));
  assert.ok(!Check(FocusCycleSchema, { ...off, phase: 'focus', startedAt: 0 }));
  for (const minutes of [0, 181, 1.1, '1']) {
    assert.ok(!Check(FocusControlSchema, { action: 'setMinutes', revision: 1, phase: 'rest', minutes }));
  }
  assert.ok(!Check(InboxPullSchema, { revision: 1, action: 'disable' }));
  assert.ok(!Check(InboxViewQuerySchema, { view: 'cycle', status: 'all', taskId: 't' }));
});

test('循环事件仅携带版本及拉取标志', () => {
  for (const pulled of [true, false]) {
    const event = { type: 'focus-cycle.changed', seq: 1, origin: { windowId: null, commandId: null }, revision: 2, pulled };
    assert.ok(Check(WorkbenchEventSchema, event));
    assert.ok(!Check(WorkbenchEventSchema, { ...event, phase: 'focus' }));
  }
});

test('时段仅包含计时阶段和安全整数毫秒', () => {
  const segment = { phase: 'rest', startedAt: 0, endedAt: 1 };
  assert.ok(Check(FocusSegmentSchema, segment));
  for (const patch of [{ phase: 'off' }, { startedAt: -1 }, { endedAt: 2 ** 53 }, { revision: 1 }]) {
    assert.ok(!Check(FocusSegmentSchema, { ...segment, ...patch }));
  }
});

test('统计快照固定 30 天，拒绝额外状态与无效阶段', () => {
  const day = { date: '2026-12-01', from: 0, until: 100, segments: [] };
  const daily = Array(30).fill(day);
  const snapshot = { revision: 1, serverNow: 10, trackingStartedAt: 0, timeZone: 'UTC', daily, running: null };
  assert.ok(Check(FocusTimeStatisticsSchema, snapshot));
  assert.ok(Check(FocusTimeStatisticsSchema, { ...snapshot, running: { phase: 'harvest', endsAt: 20 } }));
  for (const patch of [
    { captured: [] }, { timeZone: '' }, { revision: 0 }, { running: { phase: 'off', endsAt: 20 } },
    { running: { phase: 'focus', endsAt: 20, startedAt: 1 } }, { daily: daily.slice(1) }, { daily: [...daily, day] },
    { daily: [{ ...day, date: '2026-1-01' }, ...daily.slice(1)] }, { daily: [{ ...day, id: 1 }, ...daily.slice(1)] },
  ]) assert.ok(!Check(FocusTimeStatisticsSchema, { ...snapshot, ...patch }));
});
