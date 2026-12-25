import assert from 'node:assert/strict';
import test from 'node:test';
import { pullHint } from '../src/features/tasks/inbox-pull.js';

const at = new Date(2026, 9, 14, 9, 5).getTime();

test('拉取提示只说明有无新内容与上次时间，关闭循环时说明无需拉取', () => {
  assert.equal(pullHint(null), '正在读取 Inbox');
  assert.equal(pullHint({ revision: 1, lastPulledAt: at, enabled: true, hasUnpulled: true }), '拉取新内容 · 上次 09:05');
  assert.equal(pullHint({ revision: 1, lastPulledAt: at, enabled: true, hasUnpulled: false }), '没有新内容 · 上次 09:05');
  assert.equal(pullHint({ revision: 1, lastPulledAt: at, enabled: false, hasUnpulled: false }), '实时更新，无需拉取');
});
