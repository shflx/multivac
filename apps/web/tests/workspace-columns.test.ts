import assert from 'node:assert/strict';
import test from 'node:test';
import { swapColumns } from '@multivac/contracts';
import { presentColumns, projectSwap } from '../src/features/workspace/workspace-columns.js';

const layout = {
  parallelCount: 3, parallelIds: ['a', 'b', 'c'], terminalColumns: { 2: 't', 4: 'u' },
  liveTerminals: ['t', 'u'].map(terminalId => ({ terminalId, createdAt: terminalId })), isRecent: false,
};

test('两至四栏只交换两端，无效下标不产生变更', () => {
  for (const size of [2, 3, 4]) {
    const ids = Object.freeze(['a', 'b', 'c', 'd'].slice(0, size));
    for (const from of ids.keys()) for (const to of ids.keys()) {
      assert.deepEqual(swapColumns(ids, from, to), ids.map((id, i) => i === from ? ids[to] : i === to ? ids[from] : id));
    }
    for (const i of [0, -1, size, 1.5]) assert.equal(swapColumns(ids, i, 0), ids);
  }
});

test('跨会话交换终端保留遮住的会话尾部与栏外终端', () => {
  assert.deepEqual(presentColumns(layout), ['a', 'b', 'terminal:t']);
  assert.deepEqual(projectSwap(layout, 2, 0), { slots: ['b', 'a', 'c'], terminals: { 0: 't', 4: 'u' } });
  assert.equal(projectSwap(layout, 0, 1)?.terminals, layout.terminalColumns);
  assert.equal(projectSwap(layout, 1, 2)?.slots, layout.parallelIds);
  assert.equal(projectSwap(layout, 1, 1), null);
  assert.equal(projectSwap(layout, 0, 3), null);
});

test('自动补位终端交换后固定新位置，去掉栏外重复记录', () => {
  const sparse = { ...layout, parallelIds: ['a'] };
  assert.deepEqual(presentColumns(sparse), ['a', 'terminal:u', 'terminal:t']);
  assert.deepEqual(projectSwap(sparse, 1, 2), { slots: ['a'], terminals: { 1: 't', 2: 'u' } });
});

test('最近保留空位，不接受空目标或无法重放的交换', () => {
  const recent = { ...layout, parallelIds: ['a'], isRecent: true };
  assert.deepEqual(presentColumns(recent), ['a', null, 'terminal:t']);
  assert.equal(projectSwap(recent, 0, 1), null);
  assert.equal(projectSwap(recent, 0, 2), null);
  assert.deepEqual(projectSwap({ ...layout, isRecent: true }, 0, 2)?.slots, ['b', 'a', 'c']);
});
