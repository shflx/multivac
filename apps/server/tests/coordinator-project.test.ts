import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { COORDINATOR_PROJECT_PATH, DEFAULT_AGENT_ID, GLOBAL_ASSISTANT_SESSION_ID, type SetCoordinatorProject, type TaskProposalPayload } from '@multivac/contracts';
import { createMultivacApplication } from '../src/bootstrap/application.js';
import { startScriptedModel, configureScriptedModel } from './fixtures/scripted-model.js';
import { testApplicationEnvironment, testDataDir } from './fixtures/test-environment.js';

test('全局项目关联：真实 HTTP、SQLite、Pi 与任务工具保持同一默认归属，不追溯修改旧任务或提议', { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-coordinator-project-'));
  const model = await startScriptedModel();
  const dataDir = testDataDir(root);
  await configureScriptedModel(join(dataDir, 'pi'), model.endpoint);
  await writeFile(join(dataDir, 'model-settings.json'), JSON.stringify({
    revision: 0, profiles: [{ profileId: 'scripted', displayName: '受控脚本模型', provider: 'local-scripted', modelId: 'scripted', protocol: 'openai-completions', endpoint: model.endpoint }],
    defaultProfileId: 'scripted', commands: [],
  }));
  const app = createMultivacApplication({ ...testApplicationEnvironment(root), MULTIVAC_MODE: 'development', MULTIVAC_FAKE_ASSISTANT: '0', MULTIVAC_PROVIDER: 'local-scripted', MULTIVAC_MODEL: 'scripted' });
  try {
    await app.ready;
    await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    async function json(path: string, method = 'GET', body?: unknown, status = 200) {
      const response = await fetch(base + path, { method, ...(body === undefined ? {} : {
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      }) });
      const result = await response.json();
      assert.equal(response.status, status, JSON.stringify(result));
      return result;
    }
    const state = () => json(COORDINATOR_PROJECT_PATH);
    const set = (command: SetCoordinatorProject, status = 200) => json(COORDINATOR_PROJECT_PATH, 'PUT', command, status);
    let turn = 0;
    function send() {
      return json('/api/assistant/turns', 'POST', { assistantSessionId: GLOBAL_ASSISTANT_SESSION_ID, commandId: `turn-${++turn}`, text: '任务操作测试', contextRefs: [] });
    }
    async function invoke(name: 'create_task' | 'propose_create_task', args: TaskProposalPayload) {
      model.script({ toolCalls: [{ name, arguments: args }] }, { text: '处理完毕。' });
      assert.equal((await send()).terminalOutcome, 'succeeded');
      return model.takeToolResults().join('\n');
    }
    const task = (title: string) => app.tasks.list().tasks.find(item => item.title === title);
    const input = (title: string) => ({ title, goal: '核对归属', humanOnly: false });
    const latestContext = () => {
      const prompt = model.takeRequests()[0]!;
      const context = prompt.userTexts.findLast(text => text.includes('本轮全局 Multivac 的项目关联'));
      assert.ok(context);
      assert.doesNotMatch(prompt.systemPrompt, /项目甲/);
      return JSON.parse(context).project;
    };
    const createProject = async (name: string): Promise<{ projectId: string; name: string }> => (await json('/api/projects', 'POST', { name }, 201)).project;
    const a = await createProject('项目甲');
    const b = await createProject('项目乙');
    const unassociated = await state();
    assert.equal(unassociated.revision, 0);
    assert.equal(unassociated.project, null);
    assert.deepEqual(new Set(unassociated.projects), new Set([a, b].map(({ projectId, name }) => ({ projectId, name }))));
    await invoke('create_task', input('未关联'));
    assert.equal(task('未关联')?.projectId, null);
    assert.equal(latestContext(), null);

    const first = { commandId: 'link-a', revision: 0, projectId: a.projectId };
    assert.deepEqual((await set(first)).project, { projectId: a.projectId, name: a.name, status: 'available' });
    assert.equal((await set(first)).revision, 1);
    assert.match((await set({ ...first, projectId: null }, 409)).error.message, /同一关联命令/);
    assert.match((await set({ ...first, commandId: 'stale', projectId: null }, 409)).error.message, /其他窗口更新/);
    assert.equal(app.tasks.list().total, 1);
    await invoke('create_task', input('默认使用甲'));
    assert.equal(task('默认使用甲')?.projectId, a.projectId);
    assert.deepEqual(latestContext(), { projectId: a.projectId, name: a.name, status: 'available' });
    await invoke('create_task', { ...input('显式用乙'), projectId: b.projectId });
    await invoke('create_task', { ...input('显式日常'), projectId: null });
    assert.equal(task('显式用乙')?.projectId, b.projectId);
    assert.equal(task('显式日常')?.projectId, null);
    await invoke('propose_create_task', input('甲确认卡'));
    await invoke('propose_create_task', { ...input('显式乙确认卡'), projectId: b.projectId });
    const { proposals } = await json('/api/assistant/proposals');
    const card = proposals.find((proposal: { title: string }) => proposal.title === '创建任务「甲确认卡」');
    const explicit = proposals.find((proposal: { title: string }) => proposal.title === '创建任务「显式乙确认卡」');
    assert.equal(card.preview.projectId, a.projectId);
    assert.equal(explicit.preview.projectId, b.projectId);
    assert.equal(task('甲确认卡'), undefined);

    const pause = model.pauseNextReply();
    model.script({ text: '等待结束' });
    const running = send();
    const switchToB = { commandId: 'link-b', revision: 1, projectId: b.projectId };
    try {
      await pause.received;
      assert.match((await set(switchToB, 422)).error.message, /正在运行/);
    } finally { pause.release(); }
    assert.equal((await running).terminalOutcome, 'succeeded');
    assert.equal((await set(switchToB)).revision, 2);
    assert.equal((await set(first)).project.projectId, b.projectId);
    await invoke('create_task', input('切换后默认乙'));
    assert.equal(task('切换后默认乙')?.projectId, b.projectId);
    assert.equal(task('默认使用甲')?.projectId, a.projectId);
    const confirmation = await json(`/api/assistant/proposals/${card.proposalId}/decision`, 'POST', { decision: 'confirm', options: { agentId: DEFAULT_AGENT_ID } });
    assert.equal(confirmation.proposal.status, 'executed', JSON.stringify(confirmation));
    assert.equal(task('甲确认卡')?.projectId, a.projectId);

    await set({ commandId: 'unlink', revision: 2, projectId: null });
    model.takeRequests();
    await invoke('create_task', input('解除后日常'));
    assert.equal(task('解除后日常')?.projectId, null);
    assert.equal(task('切换后默认乙')?.projectId, b.projectId);
    assert.equal(latestContext(), null);
    await invoke('propose_create_task', input('解除后的确认卡'));
    const daily = (await json('/api/assistant/proposals')).proposals.find((proposal: { title: string }) => proposal.title === '创建任务「解除后的确认卡」');
    assert.equal(daily.preview.projectId, null);

    const removed = await createProject('稍后移除');
    await set({ commandId: 'link-removed', revision: 3, projectId: removed.projectId });
    const db = new DatabaseSync(join(dataDir, 'multivac.sqlite'));
    try { db.prepare('DELETE FROM project WHERE project_id = ?').run(removed.projectId); } finally { db.close(); }
    assert.deepEqual((await state()).project, { projectId: removed.projectId, status: 'unavailable' });
    model.takeRequests();
    assert.match(await invoke('create_task', input('不可用不回退')), /关联项目.*已不可用/);
    assert.deepEqual(latestContext(), { projectId: removed.projectId, status: 'unavailable' });
    assert.match(await invoke('propose_create_task', input('不可用不出卡')), /关联项目.*已不可用/);
    assert.equal(task('不可用不回退'), undefined);
    assert.ok(!(await json('/api/assistant/proposals')).proposals.some((proposal: { title: string }) => proposal.title === '创建任务「不可用不出卡」'));
    assert.match((await set({ commandId: 'invalid', revision: 4, projectId: 'missing' }, 400)).error.message, /不存在或已不可用/);
    await invoke('create_task', { ...input('项目失效时显式日常'), projectId: null });
    assert.equal(task('项目失效时显式日常')?.projectId, null);
    assert.ok(app.tasks.list().tasks.every(item => item.status === 'idle' && item.currentRunId === null));
  } finally {
    app.server.closeAllConnections();
    await new Promise<void>(resolve => app.server.close(() => resolve()));
    await app.close();
    await model.close();
    await rm(root, { recursive: true, force: true });
  }
});
