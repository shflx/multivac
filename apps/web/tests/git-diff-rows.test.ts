import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pairRows } from '../src/features/workspace/git-diff-rows.js';

test('行号、短侧占位和 Unicode 行内范围保持对应', () => {
  const { lines, pairs } = pairRows({ oldStart: 5, newStart: 9, oldCount: 3, newCount: 3, heading: '', lines: [
    { kind: 'delete', text: 'a😀z', noNewline: false }, { kind: 'delete', text: 'lost', noNewline: false },
    { kind: 'add', text: 'a😁z', noNewline: false }, { kind: 'context', text: '', noNewline: false }, { kind: 'add', text: 'extra', noNewline: true },
  ] });
  assert.deepEqual(pairs.map(p => [p.left?.old, p.right?.next]), [[5, 9], [6, undefined], [7, 10], [undefined, 11]]);
  assert.deepEqual(lines[0]?.mark, [1, 3]); assert.deepEqual(lines[2]?.mark, [1, 3]);
  assert.equal(pairs[3]?.right?.noNewline, true);
});
