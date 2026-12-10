import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { GLOBAL_ASSISTANT_SESSION_ID, UNKNOWN_CHANGE_ORIGIN, type TaskProposalPayload } from '@multivac/contracts';
import { InternalToolService, MULTIVAC_INTERNAL_TOOLS, type InternalToolServices } from '../src/application/internal-tools/index.js';
import { TaskService } from '../src/application/task-service.js';
import { createTaskKind } from '../src/application/proposals/task-proposals.js';
import { SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';
import { testToolServices } from './fixtures/tool-services.js';

test('任务创建提议只读预览，项目目录变化使预览过期，确认命令重放不重复创建', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-task-proposal-'));
  const store = new SqliteAssistantStore(join(root, 'db.sqlite'));
  let project = { name: '研究', directories: [{ path: '/research' }], defaultConstraints: '仅文本' };
  store.projects.create({ projectId: 'project', ...project, directories: [{ kind: 'mounted', path: '/research' }], createdAt: new Date().toISOString() });
  let preferred = 'writer';
  const tasks = new TaskService({ afterCommit: () => {}, facts: store.taskFacts, requireProject: () => project, describeProject: () => project, defaultAgentId: () => preferred });
  const kind = createTaskKind(tasks, { check: async () => null, name: () => '通用执行' });
  const payload = { title: '调研', goal: '比较资料', projectId: 'project' };
  const options = { agentId: 'general' };
  try {
    const draft = await kind.prepare(payload);
    assert.equal(tasks.list().total, 0);
    assert.equal((draft.preview as ReturnType<TaskService['preview']>).agentId, 'writer');
    preferred = 'reviewer';
    assert.equal(await kind.revalidate(payload, draft.preview, options), null);
    project = { ...project, directories: [{ path: '/new-directory' }] };
    assert.match((await kind.revalidate(payload, draft.preview, options))!, /已变化/);
    const current = await kind.prepare(payload);
    const origin = { ...UNKNOWN_CHANGE_ORIGIN, commandId: 'user-confirm-proposal' };
    await kind.execute(payload, current.preview, origin, options);
    await kind.execute(payload, current.preview, origin, options);
    assert.equal(tasks.list().total, 1);
    assert.equal(tasks.list().tasks[0]?.status, 'idle');
    assert.equal(store.taskRuns.active().length, 0);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test('任务确认卡按用户选择的执行智能体核对并创建，模型待核对的智能体不能确认，“我来处理”不核对', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-task-proposal-agent-'));
  const store = new SqliteAssistantStore(join(root, 'db.sqlite'));
  const tasks = new TaskService({ afterCommit: () => {}, facts: store.taskFacts, requireProject: () => undefined });
  const checked: string[] = [];
  const names: Record<string, string> = { general: '通用执行', writer: '写作', broken: '失效' };
  const kind = createTaskKind(tasks, {
    check: async (agentId) => { checked.push(agentId); return agentId === 'broken' ? '执行智能体「失效」的模型待核对。' : null; },
    name: (agentId) => names[agentId]!,
  });
  const payload = { title: '写稿', goal: '写一篇说明', agentId: 'general' };
  try {
    const draft = await kind.prepare(payload);
    assert.match((await kind.revalidate(payload, draft.preview, { agentId: 'broken' }))!, /模型待核对/);
    assert.equal(await kind.revalidate(payload, draft.preview, { agentId: 'writer' }), null);
    const receipt = await kind.execute(payload, draft.preview, { ...UNKNOWN_CHANGE_ORIGIN, commandId: 'confirm-writer' }, { agentId: 'writer' });
    assert.match(receipt.summary, /执行智能体「写作」/);
    assert.equal(tasks.list().tasks[0]?.agentId, 'writer');
    const human = { title: '参会', goal: '参加会议', humanOnly: true };
    const humanDraft = await kind.prepare(human);
    checked.length = 0;
    assert.equal(await kind.revalidate(human, humanDraft.preview, { agentId: 'broken' }), null);
    assert.deepEqual(checked, []);
    assert.doesNotMatch((await kind.execute(human, humanDraft.preview, { ...UNKNOWN_CHANGE_ORIGIN, commandId: 'confirm-human' }, { agentId: 'general' })).summary, /执行智能体/);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test('同一轮直接创建整组任务与父子依赖，无确认卡、不启动，重放不重复创建', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-task-tools-'));
  const store = new SqliteAssistantStore(join(root, 'db.sqlite'));
  let preferred = 'writer';
  const tasks = new TaskService({ afterCommit: () => {}, facts: store.taskFacts, requireProject: () => undefined, defaultAgentId: () => preferred });
  const service = new InternalToolService({
    tools: MULTIVAC_INTERNAL_TOOLS,
    // 本用例仅调用任务管理工具，不接入提议服务，确保创建不依赖确认卡。
    services: testToolServices({ tasks, taskManagement: tasks } as InternalToolServices),
    calls: store.internalToolCalls,
    currentTurn: () => ({ commandId: 'create-plan', windowId: 'window' }),
  });
  const invoke = (toolName: string, toolCallId: string, args: unknown) => service.invoke({
    assistantSessionId: GLOBAL_ASSISTANT_SESSION_ID, toolName, toolCallId, args,
  }, new AbortController().signal);
  const create = async (toolCallId: string, params: TaskProposalPayload) => {
    const result = await invoke('create_task', toolCallId, params);
    assert.equal(result.ok, true);
    if (!result.ok) throw new Error(result.reason);
    const ref = result.result.refs[0];
    assert.equal(ref?.kind, 'task');
    if (ref?.kind !== 'task') throw new Error('缺少真实任务引用');
    assert.match(result.content, /revision 1，状态 idle，尚未启动/);
    assert.ok(result.content.includes(ref.taskId));
    return tasks.get(ref.taskId);
  };
  try {
    const parent = await create('parent', { title: '上线报告系统', goal: '交付完整报告流程' });
    assert.equal(parent.agentId, 'writer');
    preferred = 'reviewer';
    const first = await create('first', { title: '整理数据', goal: '准备输入数据', parentTaskId: parent.taskId });
    assert.equal(first.agentId, 'writer');
    const parallel = await create('parallel', { title: '设计模板', goal: '完成报告模板', parentTaskId: parent.taskId });
    const finalInput = { title: '生成报告', goal: '合并数据与模板', parentTaskId: parent.taskId, dependencyIds: [first.taskId, parallel.taskId] };
    const final = await create('final', finalInput);
    assert.equal((await create('final', finalInput)).taskId, final.taskId);
    assert.equal(tasks.list().total, 4);
    assert.equal(tasks.relations(parent.taskId).summary.children.total, 3);
    assert.deepEqual(new Set(tasks.get(final.taskId).dependencyIds), new Set([first.taskId, parallel.taskId]));
    assert.deepEqual(tasks.get(parallel.taskId).dependencyIds, []);
    assert.ok(tasks.list().tasks.every((task) => task.status === 'idle' && task.currentRunId === null && task.sessionId === null));
    assert.equal(store.taskRuns.active().length, 0);

    const invalid = await invoke('create_task', 'missing-parent', { title: '无效关系', goal: '验证', parentTaskId: 'missing' });
    assert.equal(invalid.ok, false);
    if (!invalid.ok) assert.match(invalid.reason, /任务不存在或已删除/);
    const crossProject = await invoke('create_task', 'cross-project', { title: '跨项目', goal: '验证', projectId: 'other', parentTaskId: parent.taskId });
    assert.equal(crossProject.ok, false);
    if (!crossProject.ok) assert.match(crossProject.reason, /不能跨项目/);
    const cycle = await invoke('update_task', 'cycle', { taskId: first.taskId, revision: first.revision, patch: { dependencyIds: [final.taskId] } });
    assert.equal(cycle.ok, false);
    assert.deepEqual(tasks.get(first.taskId).dependencyIds, []);
    const budget = await invoke('create_task', 'budget', { title: '调整预算', goal: '验证', budget: { maxRuns: 100, maxMillis: 86400000, maxOutputBytes: 67108864 } });
    assert.equal(budget.ok, false);
    assert.equal(tasks.list().total, 4);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});
