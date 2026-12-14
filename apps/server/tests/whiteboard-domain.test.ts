import assert from 'node:assert/strict';
import test from 'node:test';
import { IMAGE_LIMITS, WHITEBOARD_LIMITS as limits } from '@multivac/contracts';
import { readScene, readWrite } from '../src/modules/whiteboard/whiteboard.js';

const frame = { type: 'frame', name: '画框', id: 'f', x: 0, y: 0, width: 100, height: 50, angle: 0, version: 1 };
const image = { id: 'i', type: 'image', frameId: 'f', fileId: 'a'.repeat(64), scale: [1, 1], x: 1, y: 2, width: 2, height: 2, angle: 0, version: 1 };
const scene = { format: 1, background: '#fff', elements: [frame, image, { ...image, id: 'j' }] };

test('场景往返保留顺序，按摘要去重图片，硬限制与解码器一致', () => {
  const result = readScene(scene);
  assert.deepEqual(JSON.parse(result.json), scene);
  assert.deepEqual([...result.images], [image.fileId]);
  assert.equal(result.frames, 1);
  assert.deepEqual([limits.imageBytes, limits.dimension, limits.pixels], [IMAGE_LIMITS.bytes, IMAGE_LIMITS.dimension, IMAGE_LIMITS.pixels]);
});

test('拒绝坏引用、重复元素、危险字段、非法格式和视野', () => {
  for (const element of [frame, { ...image, frameId: 'i' }, { ...image, fileId: 'https://example.com' },
    { ...image, boundElements: [{ type: 'text', id: 'f' }] }, { ...image, x: Infinity }, { ...image, link: 'x' },
    { ...image, type: 'embed' }, { ...image, customData: {} }, { ...image, strokeColor: 'url(x)' }]) {
    assert.throws(() => readScene({ ...scene, elements: [frame, element] }), { status: 400 });
  }
  for (const fields of [{ format: 2 }, { zoom: 2 }, JSON.parse('{"__proto__":{}}')]) {
    assert.throws(() => readScene({ ...scene, ...fields }), { status: 400 });
  }
  assert.throws(() => readWrite({ kind: 'clear', commandId: 'id', scope: 'a'.repeat(32), expectedRevision: 0, scene }), { status: 400 });
});

test('紧凑 UTF-8 字节、嵌套、元素和点列边界', () => {
  const name = frame.name + 'a'.repeat(limits.sceneBytes - readScene(scene).bytes);
  const large = { ...scene, elements: [{ ...frame, name }, ...scene.elements.slice(1)] };
  assert.equal(readScene(large).bytes, limits.sceneBytes);
  assert.throws(() => readScene({ ...large, background: '#ffff' }), { status: 413 });
  assert.throws(() => readScene({ ...scene, elements: Array(limits.elements + 1).fill(frame) }), { status: 413 });
  assert.throws(() => readScene(JSON.parse('['.repeat(17) + ']'.repeat(17))), { status: 413 });
  const line = { ...image, type: 'line', points: Array(limits.points + 1).fill([1, 2]) };
  const { fileId, scale, ...element } = line;
  assert.throws(() => readScene({ ...scene, elements: [frame, element] }), { status: 413 });
});
