import assert from 'node:assert/strict';
import test from 'node:test';
import type { DailyItem } from '@multivac/contracts';
import { memoConflictAction, sortDaily } from '../src/features/daily/daily-view.js';

const item: DailyItem = { id: '1', revision: 1, kind: 'item', title: '事项', date: '2026-11-27', time: null, deadline: null, important: false, projectId: null, source: null, position: 1, createdAt: '', completedAt: null, taskId: null };

test('时间优先，随时组按重点和自定义顺序排列', () => {
  const items = [item, { ...item, id: '2', important: true, position: 2 }, { ...item, id: '3', time: '09:00', important: true }, { ...item, id: '4', time: '08:30' }];
  assert.deepEqual(items.sort(sortDaily).map(value => value.id), ['4', '3', '2', '1']);
});

test('便签只在同一事项的其他字段更新后自动重试一次，清空和覆盖也需重新比对', () => {
  const latest = { ...item, revision: 2, important: true };
  assert.equal(memoConflictAction(item, latest, false), 'retry');
  assert.equal(memoConflictAction(item, latest, true), 'stop');
  assert.equal(memoConflictAction(item, { ...latest, id: '2' }, false), 'stop');
  assert.equal(memoConflictAction(item, { ...latest, memo: '新增' }, false), 'compare');
  assert.equal(memoConflictAction({ ...item, memo: '原文' }, latest, true), 'compare');
  assert.equal(memoConflictAction({ ...item, memo: '原文' }, { ...latest, memo: '原文 ' }, false), 'compare');
});
