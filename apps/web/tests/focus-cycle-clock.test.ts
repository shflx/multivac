import assert from 'node:assert/strict';
import test from 'node:test';
import type { FocusCycle } from '@multivac/contracts';
import { focusView, formatCountdown, parseMinutes, type ClockSample } from '../src/features/focus-cycle/focus-clock.js';

const minutes = { harvest: 10, focus: 40, rest: 5 };
const sample = (phase: 'harvest' | 'focus' | 'rest', serverNow: number): ClockSample =>
  ({ cycle: { revision: 1, lastPulledAt: 0, minutes, phase, startedAt: 0, endsAt: 600_000 } satisfies FocusCycle, serverNow, sampledAt: 5_000 });

test('剩余时间按服务端时刻加单调时钟推算，向上取整且不小于零', () => {
  assert.equal(focusView(sample('harvest', 0), 5_000).seconds, 600);
  assert.equal(focusView(sample('harvest', 0), 5_001).seconds, 600);
  assert.equal(focusView(sample('harvest', 0), 6_000).seconds, 599);
  const expired = focusView(sample('harvest', 599_000), 90_000);
  assert.deepEqual([expired.phase, expired.seconds, expired.progress], ['harvest', 0, 1], '到零后不自行切换阶段');
});

test('提示写明阶段和剩余分钟；只有专注的最后一分钟提醒将结束', () => {
  assert.equal(focusView(sample('harvest', 1_000), 5_000).label, '处理 · 剩 10 分钟');
  assert.equal(focusView(sample('focus', 539_000), 5_000).ending, false);
  assert.equal(focusView(sample('focus', 540_000), 5_000).ending, true);
  assert.equal(focusView(sample('rest', 540_000), 5_000).ending, false);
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
