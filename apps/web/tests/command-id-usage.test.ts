import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('Web 源码仅在 UUID 兜底模块中直接访问 crypto.randomUUID', () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url));
  const fallback = join(src, 'data', 'command-id.ts');
  const violations = readdirSync(src, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && /\.tsx?$/u.test(entry.name))
    .map(entry => join(entry.parentPath, entry.name))
    .filter(path => path !== fallback && readFileSync(path, 'utf8').includes('crypto.randomUUID'))
    .map(path => relative(src, path))
    .sort();

  assert.deepEqual(violations, [], '请使用 newCommandId()，它支持局域网 HTTP 页面');
});
