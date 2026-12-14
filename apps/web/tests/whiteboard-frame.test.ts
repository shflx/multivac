import assert from 'node:assert/strict';
import test from 'node:test';
import { spatialOrder, filterFrames, currentFrame } from '../src/features/whiteboard/frame-index.js';

test('按首框中线分行，过滤已删除和非画框，重叠按空间顺序高亮', () => {
  const frame = { id: 'b', type: 'frame', name: 'Hello', x: 8, y: 0, width: 100, height: 50, angle: 0 };
  const frames = spatialOrder([frame, { ...frame, id: 'a', name: null, x: 0, y: 20 },
    { ...frame, id: 'c', y: 25, x: -10 }, { ...frame, type: 'rectangle' }, { ...frame, isDeleted: true }]);
  assert.deepEqual(frames.map(f => f.id), ['a', 'b', 'c']);
  assert.equal(filterFrames(frames, ' FRAME ')[0]?.id, 'a');
  assert.equal(filterFrames(frames, 'hel').length, 2);
  assert.equal(currentFrame(frames, { width: 400, height: 100, zoom: { value: 2 }, scrollX: 50, scrollY: 0 })?.id, 'a');
});
