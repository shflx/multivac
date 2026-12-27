import assert from 'node:assert/strict';
import test from 'node:test';
import type { DeletedProject, Project, Workspace } from '@multivac/contracts';
import { DeletedProjects, withDeletedProjects } from '../src/features/workspace/deleted-projects.js';

const project = (projectId: string): Project => ({
  projectId, name: `项目 ${projectId}`, directories: [], defaultConstraints: '', createdAt: 't', updatedAt: 't',
});
const deleted = (projectId: string): DeletedProject => ({ ...project(projectId), deletedAt: '2026-10-01T00:00:00.000Z' });

test('删除与恢复立即反映；先发出、后返回的读取不覆盖新结果', async () => {
  const pending: ((value: DeletedProject[]) => void)[] = [];
  const store = new DeletedProjects(() => new Promise((resolve) => { pending.push(resolve); }));
  const ids = () => store.snapshot()?.map((item) => item.projectId);
  const loading = store.ensureLoaded();
  pending[0]!([]);
  await loading;

  store.apply('deleted', project('a'));
  assert.deepEqual(ids(), ['a']);
  store.apply('restored', project('a'));
  assert.deepEqual(ids(), []);
  pending[2]!([]);
  pending[1]!([deleted('a')]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(ids(), []);
});

test('读取失败后可重读；从未读取过时 refresh 不发请求', async () => {
  let calls = 0;
  const store = new DeletedProjects(async () => { if (++calls === 1) throw new Error('网络错误'); return [deleted('a')]; });
  await store.refresh();
  assert.equal(calls, 0);
  await assert.rejects(store.ensureLoaded());
  await store.ensureLoaded();
  assert.equal(store.snapshot()?.length, 1);
});

test('查名称的列表附上已删除项目，同一项目以现有工作区为准', () => {
  const current: Workspace = { workspaceId: 'a', name: '现有', project: project('a') };
  assert.equal(withDeletedProjects(null, [deleted('b')]), null);
  assert.deepEqual(withDeletedProjects([current], [deleted('a'), deleted('b')])?.map((item) => item.name), ['现有', '项目 b']);
});
