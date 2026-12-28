import assert from 'node:assert/strict';
import test from 'node:test';
import type { FocusCycle } from '@multivac/contracts';
import { focusView, formatCountdown, parseMinutes, type ClockSample } from '../src/features/focus-cycle/focus-clock.js';

const minutes = { harvest: 10, focus: 40, rest: 5 };
const sample = (phase: 'harvest' | 'focus' | 'rest', serverNow: number): ClockSample =>
  ({ cycle: { revision: 1, lastPulledAt: 0, minutes, phase, startedAt: 0, endsAt: 600_000 } satisfies FocusCycle, serverNow, sampledAt: 5_000 });

const counting = (clock: ClockSample, now: number) => {
  const view = focusView(clock, now);
  assert.ok(view.phase !== 'off' && !view.due);
  return view;
};

test('剩余时间按服务端时刻加单调时钟推算，向上取整', () => {
  assert.equal(counting(sample('harvest', 0), 5_000).seconds, 600);
  assert.equal(counting(sample('harvest', 0), 5_001).seconds, 600);
  assert.equal(counting(sample('harvest', 0), 6_000).seconds, 599);
});

test('结束时间一过即为已到点，停在原阶段并按分钟写明多久', () => {
  assert.equal(counting(sample('harvest', 599_999), 5_000).seconds, 1);
  const due = (elapsed: number) => focusView(sample('focus', 600_000 + elapsed), 5_000);
  assert.deepEqual(due(0), { phase: 'focus', due: true, since: '刚刚到点', label: '专注时间到 · 刚刚到点' });
  assert.equal(due(3 * 60_000).label, '专注时间到 · 已到点 3 分钟');
  assert.equal(due(125 * 60_000).label, '专注时间到 · 已到点 2 小时');
});

test('提示写明阶段和剩余分钟；只有专注的最后一分钟提醒将结束', () => {
  assert.equal(focusView(sample('harvest', 1_000), 5_000).label, '调度 · 剩 10 分钟');
  assert.equal(counting(sample('focus', 539_000), 5_000).ending, false);
  assert.equal(counting(sample('focus', 540_000), 5_000).ending, true);
  assert.equal(counting(sample('rest', 540_000), 5_000).ending, false);
  const off: ClockSample = { cycle: { revision: 1, lastPulledAt: 0, minutes, phase: 'off' }, serverNow: 0, sampledAt: 0 };
  assert.equal(focusView(off, 0).label, '专注循环已关闭');
});

test('倒计时补零，超过一小时仍以分钟计', () => {
  assert.equal(formatCountdown(65), '01:05');
  assert.equal(formatCountdown(0), '00:00');
  assert.equal(formatCountdown(6_000), '100:00');
});

test('时长只接受 1–180 的整数', () => {
  assert.deepEqual(['1', ' 45 ', '180'].map(parseMinutes), [1, 45, 180]);
  for (const text of ['', '0', '181', '1.5', '-3', '1e2', 'abc']) assert.equal(parseMinutes(text), null, text);
});
