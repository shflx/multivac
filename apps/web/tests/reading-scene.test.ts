import assert from 'node:assert/strict';
import { test } from 'node:test';
import { switchBranch } from '../src/features/workspace/git-scene.js';
import { emptyReading, navigateReading, openReading, openReferencedReading, readingStorageKey, restoreReading } from '../src/features/workspace/reading-scene.js';

test('历史保存位置，导航不回滚最近文件、目录偏好；新打开清空前进', () => {
  let scene = openReading(emptyReading('/root').files, 'a.md', { line: 12 });
  scene = { ...scene, position: { ...scene.position, scrollTop: 123, scrollLeft: 45, positioned: true, query: '原文' } };
  scene = openReading(scene, 'b.ts');
  scene = { ...scene, expandedDirs: ['docs'], directoryOpen: false };
  const previous = navigateReading(scene, 'previous');
  assert.equal(previous.position.path, 'a.md'); assert.equal(previous.position.scrollTop, 123); assert.equal(previous.position.query, '原文');
  assert.deepEqual(previous.recent, ['b.ts', 'a.md']); assert.deepEqual(previous.expandedDirs, ['docs']); assert.equal(previous.directoryOpen, false);
  const forward = navigateReading(previous, 'forward'); assert.equal(forward.position.path, 'b.ts');
  const opened = openReading(previous, 'c.txt'); assert.equal(opened.future.length, 0);
  assert.deepEqual(openReading(opened, 'c.txt').recent, opened.recent);
});

test('本机恢复按工作区、会话和原根目录隔离，损坏或越界记录拒绝', () => {
  assert.notEqual(readingStorageKey('recent', 'a'), readingStorageKey('default', 'a'));
  assert.notEqual(readingStorageKey('default', 'a'), readingStorageKey('default', 'b'));
  const scene = emptyReading('/old');
  scene.files = openReading(scene.files, 'notes.txt');
  scene.slot = { kind: 'git', view: 'auto' };
  scene.git.work.selected = { group: 'staged', path: 'notes.txt' };
  scene.git.history.top = 55;
  assert.deepEqual(restoreReading(JSON.stringify(scene), '/old'), scene);
  for (const raw of ['{', JSON.stringify({ ...scene, version: 3 }), JSON.stringify({ ...scene, files: { ...scene.files, position: { ...scene.files.position, path: '../secret' } } }), JSON.stringify({ ...scene, files: { ...scene.files, recent: Array(21).fill('x') } })]) assert.deepEqual(restoreReading(raw, '/old'), emptyReading('/old'));
  const moved = restoreReading(JSON.stringify(scene), '/new');
  assert.equal(moved.files.position.path, null); assert.match(moved.files.notice!, /工作目录已变化/);
});

test('仅 v2 缺失时迁移旧文件槽，保留历史和隐藏状态，不接受越界路径', () => {
  const files = openReading(emptyReading('/root').files, 'a.md');
  const old = { version: 1, root: '/root', ...files, hidden: false, view: 'original' };
  const read = (value: unknown) => restoreReading(JSON.stringify(value), '/root', true);
  assert.deepEqual(read(old).slot, { kind: 'files', view: 'original' });
  assert.deepEqual(read({ ...old, hidden: true }).slot, { kind: 'closed' });
  assert.deepEqual(read(old).files, files);
  assert.deepEqual(read({ ...old, recent: ['../bad'] }), emptyReading('/root'));
  assert.deepEqual(restoreReading(JSON.stringify(old), '/root'), emptyReading('/root'));
});

test('旧 v2 恢复选择，分支切换保留最近 20 个非活动现场和只看新提交偏好', () => {
  const scene = emptyReading('/root');
  scene.slot = { kind: 'git', view: 'auto' };
  const selected = { sha: 'a'.repeat(40), path: 'src/main.ts' };
  scene.git.history.selected = selected;
  const legacy = JSON.parse(JSON.stringify(scene));
  for (const key of ['recent', 'ref', 'newOnly']) delete legacy.git.history[key];
  assert.deepEqual(restoreReading(JSON.stringify(legacy), '/root'), scene);
  legacy.git.history.ref = 'HEAD~1';
  assert.deepEqual(restoreReading(JSON.stringify(legacy), '/root'), emptyReading('/root'));
  let history = { ...scene.git.history, newOnly: true };
  for (let n = 0; n < 20; n++) history = switchBranch(history, `refs/heads/b${n}`);
  assert.equal(history.selected, null);
  scene.git.history = switchBranch(history, null);
  assert.deepEqual(scene.git.history.selected, selected);
  assert.deepEqual(restoreReading(JSON.stringify(scene), '/root'), scene);
  history = switchBranch(history, 'refs/remotes/origin/main');
  assert.equal(history.recent.length, 20);
  assert.equal(switchBranch(history, null).selected, null);
});

test('同一原文再次跳转优先保留全部祖先，清除目录筛选而不改阅读位置和目录开关', () => {
  const path = 'src/lib/code/a.ts';
  const current = openReading(emptyReading('/root').files, path);
  const expandedDirs = ['src', ...Array.from({ length: 199 }, (_, i) => `other${i}`)];
  const next = openReferencedReading({ ...current, directoryOpen: false, search: 'other', expandedDirs }, { root: '/root', path, href: path });
  assert.equal(next.expandedDirs.length, 200);
  assert.deepEqual(next.expandedDirs.slice(-4), ['other198', 'src', 'src/lib', 'src/lib/code']);
  assert.equal(next.search, '');
  assert.equal(next.directoryOpen, false);
  assert.deepEqual(next.position, current.position);
  assert.deepEqual(next.history, current.history);
});
