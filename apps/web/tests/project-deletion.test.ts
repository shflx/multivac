import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { ProjectDeletionPreview } from '@multivac/contracts';
import { deleteProject } from '../src/data/project-lifecycle-api.js';
import { deletionImpact, groupBlockers, settleLifecycle } from '../src/features/projects/project-deletion.js';

const preview: ProjectDeletionPreview = {
  projectId: 'p-1', name: '研究', fingerprint: 'a'.repeat(64), blockers: [],
  archiveSessions: 0, cancelTasks: 0, revokeGrants: 0, pauseSchedules: 0, retainedDirectories: [],
};

async function outcomeOf(t: TestContext, respond: () => Promise<Response>) {
  t.mock.method(globalThis, 'fetch', respond);
  return settleLifecycle(deleteProject('p-1', { commandId: 'c-1', name: '研究', fingerprint: preview.fingerprint }));
}
const json = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });

test('删除影响不列数量为 0 的项，始终说明不删文件与可恢复', () => {
  assert.equal(deletionImpact(preview).length, 2);
  const lines = deletionImpact({ ...preview, archiveSessions: 2, cancelTasks: 1 });
  assert.equal(lines.length, 4);
  assert.match(lines[0]!, /归档 2 个会话/u);
  assert.match(lines[1]!, /取消 1 个未完成任务。取消不能撤回/u);
});

test('阻塞对象按固定的类型顺序归组，不遗漏同类对象', () => {
  const blocker = (kind: ProjectDeletionPreview['blockers'][number]['kind'], id: string) => ({ kind, id, title: id, reason: '运行中' });
  const groups = groupBlockers([blocker('terminal', 't-1'), blocker('session', 's-1'), blocker('terminal', 't-2')]);
  assert.deepEqual(groups.map(({ label, items }) => [label, items.map(({ id }) => id)]), [['会话', ['s-1']], ['终端', ['t-1', 't-2']]]);
});

test('网络中断、正文不可读、5xx 与不符契约的成功响应都是结果未知', async (t) => {
  for (const respond of [
    async () => { throw new TypeError('Failed to fetch'); },
    async () => new Response('<html>', { status: 502 }),
    json(500, { error: { code: 'INTERNAL', message: '内部错误' } }),
    json(200, { deleted: true }),
  ]) assert.deepEqual(await outcomeOf(t, respond), { status: 'unknown' });
});

test('409 带回最新预览；没有预览的拒绝只保留原说明', async (t) => {
  const latest = { ...preview, archiveSessions: 3 };
  assert.deepEqual(await outcomeOf(t, json(409, { error: { code: 'COMMAND_STATE_MISMATCH', message: '已变化' }, preview: latest })),
    { status: 'rejected', message: '已变化', preview: latest });
  assert.deepEqual(await outcomeOf(t, json(404, { error: { code: 'PROJECT_NOT_FOUND', message: '项目不存在。' } })),
    { status: 'rejected', message: '项目不存在。' });
});
