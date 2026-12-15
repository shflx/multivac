import assert from 'node:assert/strict';
import test from 'node:test';
import type { Task, TaskRun } from '@multivac/contracts';
import { noProgressSince, NO_PROGRESS_MS, requestIdleTimeout } from '../src/application/run-observation.js';

const at = '2026-01-01T00:00:00.000Z';
const task = { status: 'running' } as Task;
const baseRun = { status: 'running', stopConfirmed: false, stopIntent: null, pendingToolIds: [], startedAt: at } as unknown as TaskRun;
const now = Date.parse(at) + NO_PROGRESS_MS;

test('可控时钟验证阈值、活动恢复与工具和人工等待豁免，不修改停止事实', () => {
  const run = baseRun;
  assert.equal(noProgressSince(task, run, now - 1), null);
  assert.equal(noProgressSince(task, run, now), at);
  assert.equal(run.stopConfirmed, false);
  assert.equal(noProgressSince(task, { ...run, pendingToolIds: ['long-command'] }, now), null);
  assert.equal(noProgressSince(task, { ...run, nativePendingIds: ['native'] }, now), null);
  assert.equal(noProgressSince(task, { ...run, lastActivityAt: new Date(now).toISOString() }, now), null);
  for (const status of ['waiting', 'review', 'paused', 'recovery'] as const) assert.equal(noProgressSince({ ...task, status }, run, now), null);
  assert.equal(noProgressSince(task, { ...run, stopIntent: 'pause' }, now), null);
});

test('托管搜索请求租约不屏蔽无进展提示和响应静默超时，真实在途工具仍豁免', () => {
  const run = { ...baseRun, lastActivityAt: at, nativePendingIds: ['native-web:request'] };
  assert.equal(noProgressSince(task, run, now), at);
  assert.equal(requestIdleTimeout(run, now, NO_PROGRESS_MS)?.phase, 'response-idle');
  for (const waiting of [{ ...run, pendingToolIds: ['native-web:request'] }, { ...run, nativePendingIds: ['native-web:request', 'other'] }]) {
    assert.equal(noProgressSince(task, waiting, now), null);
    assert.equal(requestIdleTimeout(waiting, now, NO_PROGRESS_MS), undefined);
  }
});
