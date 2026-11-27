import assert from 'node:assert/strict';
import test from 'node:test';
import type { DailyItem } from '@multivac/contracts';
import { carryLabel, sortDaily } from '../src/features/daily/daily-view.js';

const item: DailyItem = { id: '1', revision: 1, kind: 'item', title: '事项', date: '2026-11-27', time: null, deadline: null, important: false, projectId: null, source: null, position: 1, createdAt: '', completedAt: null, taskId: null };

test('时间优先，随时组按重点和自定义顺序排列', () => {
  const items = [item, { ...item, id: '2', important: true, position: 2 }, { ...item, id: '3', time: '09:00', important: true }, { ...item, id: '4', time: '08:30' }];
  assert.deepEqual(items.sort(sortDaily).map(value => value.id), ['4', '3', '2', '1']);
  assert.equal(carryLabel(item.date, '2026-11-28'), '昨天留下');
  assert.equal(carryLabel(item.date, '2026-12-01'), '4 天前留下');
});
