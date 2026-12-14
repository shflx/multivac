import test from 'node:test';
import assert from 'node:assert/strict';
import { project, remap, select } from '../src/features/whiteboard/scene-codec.js';

const base = { x: 0, y: 0, width: 100, height: 100, angle: 0, version: 1, groupIds: ['g'] };
const scene = project([
  { ...base, id: 'f', type: 'frame', name: null },
  { ...base, id: 'r', type: 'rectangle', frameId: 'f', boundElements: [{ type: 'arrow', id: 'a' }] },
  { ...base, id: 'a', type: 'arrow', points: [[0, 0], [100, 100]], startBinding: { elementId: 'r', focus: 0, gap: 1 } },
], '#fff');

test('追加时独立重建组、画框与双向绑定，拒绝借用现有元素', () => {
  const [frame, rect, arrow] = remap(scene.elements, { x: 200, y: 300 });
  assert.notEqual(frame?.id, 'f');
  assert.equal(frame?.x, 150);
  assert.equal(rect?.frameId, frame?.id);
  assert.equal(rect?.groupIds?.[0], frame?.groupIds?.[0]);
  assert.notEqual(rect?.groupIds?.[0], 'g');
  assert.equal(rect?.boundElements?.[0]?.id, arrow?.id);
  assert.ok(arrow?.type === 'arrow' && arrow.startBinding?.elementId === rect?.id);
  assert.throws(() => remap(scene.elements.slice(1)));
});

test('选框包含子元素，不带范围外引用', () => {
  const subset = select(scene, new Set(['f']));
  assert.deepEqual(subset.elements.map(e => e.id), ['f', 'r']);
  assert.deepEqual(subset.elements[1]?.boundElements, []);
});
