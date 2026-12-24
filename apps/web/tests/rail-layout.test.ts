import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WORKSPACE_RAIL_WIDTH, WORKSPACE_READABLE_COLUMN_WIDTH, railIsCrowded, railLocateScrollTop } from '../src/features/workspace/rail-layout.js';

test('停靠阈值按实际可用宽度与呈现栏数计算，助手并排占用由容器宽度扣除', () => {
  for (const count of [1, 2, 3, 4]) {
    const minimum = WORKSPACE_RAIL_WIDTH + WORKSPACE_READABLE_COLUMN_WIDTH * count;
    assert.equal(railIsCrowded(minimum, count), false);
    assert.equal(railIsCrowded(minimum - 1, count), true);
  }
  assert.equal(railIsCrowded(1440, 3), false);
  assert.equal(railIsCrowded(1440 - WORKSPACE_READABLE_COLUMN_WIDTH, 3), true);
});

test('定位项目按最小距离滚动，优先保证标题可见', () => {
  const locate = (scrollTop: number, groupTop: number, groupHeight: number, wasExpanded = false) =>
    railLocateScrollTop({ scrollTop, viewportHeight: 400, groupTop, groupHeight, wasExpanded });

  assert.equal(locate(100, 150, 200), 100, '整组可见时不滚动');
  assert.equal(locate(0, 900, 200), 700, '在下方时滚到刚好露出整组');
  assert.equal(locate(0, 300, 200), 100, '内容被截断时补足露出');
  assert.equal(locate(500, 300, 200), 300, '在上方时标题对齐顶部');
  assert.equal(locate(0, 900, 400), 900, '与视口等高时标题对齐顶部');
  assert.equal(locate(0, 100, 1000), 100, '高于视口时标题对齐顶部');
});

test('原本已展开且占据大部分视口的项目保持阅读位置', () => {
  const locate = (scrollTop: number, wasExpanded: boolean) =>
    railLocateScrollTop({ scrollTop, viewportHeight: 400, groupTop: 100, groupHeight: 1000, wasExpanded });

  assert.equal(locate(500, true), 500);
  assert.equal(locate(500, false), 100, '刚自动展开的项目不算正在阅读');
  assert.equal(locate(900, true), 100, '只占一半视口时仍然定位');
  assert.equal(locate(899, true), 899);
  assert.equal(locate(1200, true), 100, '已滚出视口时重新定位');
});
