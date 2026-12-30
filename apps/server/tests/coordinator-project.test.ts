import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { COORDINATOR_PROJECT_PATH, DEFAULT_AGENT_ID, GLOBAL_ASSISTANT_SESSION_ID, type SetCoordinatorProject, type TaskProposalPayload } from '@multivac/contracts';
import { createMultivacApplication } from '../src/bootstrap/application.js';
import { startScriptedModel, configureScriptedModel } from './fixtures/scripted-model.js';
import { testApplicationEnvironment, testDataDir } from './fixtures/test-environment.js';

async function coordinatorFixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'multivac-coordinator-project-'));
  const model = await startScriptedModel();
  const dataDir = testDataDir(root);
  await configureScriptedModel(join(dataDir, 'pi'), model.endpoint);
  await writeFile(join(dataDir, 'model-settings.json'), JSON.stringify({
    revision: 0, profiles: [{ profileId: 'scripted', displayName: '受控脚本模型', provider: 'local-scripted', modelId: 'scripted', protocol: 'openai-completions', endpoint: model.endpoint }],
    defaultProfileId: 'scripted', commands: [],
  }));
  const app = createMultivacApplication({ ...testApplicationEnvironment(root), MULTIVAC_MODE: 'development', MULTIVAC_FAKE_ASSISTANT: '0', MULTIVAC_PROVIDER: 'local-scripted', MULTIVAC_MODEL: 'scripted' });
  t.after(async () => {
    app.server.closeAllConnections();
    await new Promise<void>(resolve => app.server.close(() => resolve()));
    await app.close();
    await model.close();
    await rm(root, { recursive: true, force: true });
  });
  await app.ready;
  await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  async function json(path: string, method = 'GET', body?: unknown, status = 200) {
    const response = await fetch(base + path, { method, signal: t.signal, ...(body === undefined ? {} : {
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }) });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }
  let turn = 0;
  function send() {
    return json('/api/assistant/turns', 'POST', { assistantSessionId: GLOBAL_ASSISTANT_SESSION_ID, commandId: `turn-${++turn}`, text: '任务操作测试', contextRefs: [] });
  }
  return { app, model, json, send, dataDir };
}

test('全局项目关联：真实 HTTP、SQLite、Pi 与任务工具保持同一默认归属，不追溯修改旧任务或提议', { timeout: 90_000 }, async t => {
    const { app, model, json, send, dataDir } = await coordinatorFixture(t);
    const state = () => json(COORDINATOR_PROJECT_PATH);
    const set = (command: SetCoordinatorProject, status = 200) => json(COORDINATOR_PROJECT_PATH, 'PUT', command, status);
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
});

test('全局项目委派：真实 Pi 核对目录、动态卸载与取消后的改动记录', { timeout: 30_000 }, async t => {
  const { app, model, json, send } = await coordinatorFixture(t);
  const project = async (name: string) => (await json('/api/projects', 'POST', { name }, 201)).project;
  const a = await project('甲'), b = await project('乙'), extra = await project('附加');
  const primary = a.directories[0].path, other = b.directories[0].path, mounted = extra.directories[0].path;
  await json(`/api/projects/${a.projectId}`, 'PATCH', { directories: [primary, mounted], defaultConstraints: '遵循甲项目约定' });
  await writeFile(join(primary, 'AGENTS.md'), '甲目录约定');
  await writeFile(join(mounted, 'probe'), '附加目录可读');
  await writeFile(join(other, 'probe'), '乙内容');
  await writeFile(join(app.workPaths.multivacDir, 'probe'), '父级内容');
  await app.agents.update('general', { commandId: 'enable', revision: 1, patch: { delegable: true, description: '独立检查项目' } });
  const delegate = { name: 'delegate_to_subagent', arguments: { projectId: a.projectId, agentId: null, mode: 'write', writeScope: ['result'], goal: '核对', context: '', reason: '独立检查', deliverable: '结论' } };
  const read = (root: string) => ({ name: 'read', arguments: { path: join(root, 'probe') } });
  model.script({ toolCalls: [delegate] }, { toolCalls: [read(other), read(app.workPaths.multivacDir), read(mounted)] },
    { toolCalls: [{ name: 'write', arguments: { path: 'result', content: '保留' } }] },
    { toolCalls: [read(mounted)] }, { text: '完成' }, { text: '返回' });
  const pause = model.pauseNextReply();
  const pending = send();
  const next = async (gate: typeof pause) => {
    await gate.received;
    const following = model.pauseNextReply();
    gate.release();
    return following;
  };
  const first = await next(pause);
  const reads = await next(first);
  const write = await next(reads);
  await write.received;
  const requests = model.takeRequests();
  assert.match(requests[0]!.toolDescriptions.delegate_to_subagent!, /独立检查项目/);
  assert.match(requests[1]!.systemPrompt, /遵循甲项目约定/);
  assert.match(requests[1]!.systemPrompt, /甲目录约定/);
  const results = model.takeToolResults();
  assert.equal(results.filter(text => text.includes('范围不足')).length, 2, JSON.stringify(results));
  assert.ok(results.some(text => text.includes('附加目录可读')));
  await json(`/api/projects/${a.projectId}`, 'PATCH', { directories: [primary] });
  const removed = await next(write);
  await removed.received;
  assert.match(model.takeToolResults().join(''), /范围不足/);
  await json('/api/assistant/turns/current/cancel', 'POST', { assistantSessionId: GLOBAL_ASSISTANT_SESSION_ID, commandId: 'cancel' });
  removed.release();
  await pending;
  const run = app.subagents.repository.page(GLOBAL_ASSISTANT_SESSION_ID, 0, 1).items[0]!.run;
  assert.equal(run.status, 'cancelled');
  assert.equal(run.stopConfirmed, true);
  const db = new DatabaseSync(app.paths.databasePath, { readOnly: true });
  try {
    const usage = db.prepare(`SELECT DISTINCT json_extract(record_json, '$.projectId') AS projectId
      FROM token_usage_request WHERE json_extract(record_json, '$.subagentRunId') = ?`).all(run.id);
    assert.deepEqual(usage.map(row => row.projectId), [a.projectId]);
  } finally { db.close(); }
  assert.deepEqual(run.changedFiles, [await realpath(join(primary, 'result'))]);
  assert.equal(await readFile(join(primary, 'result'), 'utf8'), '保留');
});

test('全局两层真实 Pi：工具只注入至第一层，第二层仅回传摘要且用量归根和冻结项目', { timeout: 30_000 }, async t => {
  const { app, model, json, send } = await coordinatorFixture(t);
  const project = (await json('/api/projects', 'POST', { name: '两层' }, 201)).project;
  await app.agents.update('general', { commandId: 'enable', revision: 1, patch: { delegable: true, description: '独立检查' } });
  const name = 'delegate_to_subagent';
  const args = { agentId: 'general', mode: 'read', writeScope: [], goal: '核对', context: '', reason: '独立检查', deliverable: '结论' };
  model.script({ toolCalls: [{ name, arguments: { ...args, projectId: project.projectId } }] },
    { toolCalls: [{ name, arguments: { ...args, context: '末层私有资料' } }] },
    { text: '末层核对完成' }, { text: '上级已复核' }, { text: '根会话结束' });
  await send();
  const first = app.subagents.repository.page(GLOBAL_ASSISTANT_SESSION_ID, 0, 1).items[0]!.run;
  const second = app.subagents.repository.page(first.sessionId, 0, 1).items[0]?.run;
  assert.ok(second, first.summary);
  assert.equal(second.status, 'succeeded', second.summary);
  const requests = model.takeRequests();
  assert.ok(requests[1]!.toolDescriptions[name]);
  for (const tool of [name, 'list_mcp_tools', 'call_mcp_tool', 'skill_load', 'request_task_input', 'submit_task_result']) {
    assert.equal(requests[2]!.toolDescriptions[tool], undefined);
  }
  const replies = model.takeToolResults();
  assert.match(replies[0]!, /末层核对完成/);
  assert.doesNotMatch(replies[0]!, /末层私有资料/);
  assert.match(replies[1]!, /上级已复核/);
  assert.doesNotMatch(replies[1]!, /末层核对完成/);
  const db = new DatabaseSync(app.paths.databasePath, { readOnly: true });
  try {
    const usage = db.prepare(`SELECT json_extract(record_json, '$.projectId') AS projectId,
      json_extract(record_json, '$.parentSessionId') AS owner FROM token_usage_request
      WHERE json_extract(record_json, '$.subagentRunId') = ?`).get(second.id);
    assert.equal(usage?.projectId, project.projectId);
    assert.equal(usage?.owner, GLOBAL_ASSISTANT_SESSION_ID);
  } finally { db.close(); }
});
