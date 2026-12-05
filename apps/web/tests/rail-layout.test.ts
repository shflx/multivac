import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WORKSPACE_RAIL_WIDTH, WORKSPACE_READABLE_COLUMN_WIDTH, railIsCrowded } from '../src/features/workspace/rail-layout.js';

test('停靠阈值按实际可用宽度与呈现栏数计算，助手并排占用由容器宽度扣除', () => {
  for (const count of [1, 2, 3, 4]) {
    const minimum = WORKSPACE_RAIL_WIDTH + WORKSPACE_READABLE_COLUMN_WIDTH * count;
    assert.equal(railIsCrowded(minimum, count), false);
    assert.equal(railIsCrowded(minimum - 1, count), true);
  }
  assert.equal(railIsCrowded(1440, 3), false);
  assert.equal(railIsCrowded(1440 - WORKSPACE_READABLE_COLUMN_WIDTH, 3), true);
});
