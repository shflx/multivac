import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Check } from 'typebox/value';
import { DailyConvertReceiptSchema, DeviceTaskDetailSchema, TaskListSchema, type ArtifactVersion } from '@multivac/contracts';
import { createArtifactHandler } from '../src/adapters/http/artifact-routes.js';
import { createDailyRequestHandler } from '../src/adapters/http/daily-routes.js';
import { createInboxHandler } from '../src/adapters/http/inbox-routes.js';
import { markRemoteRequest } from '../src/adapters/http/remote-policy.js';
import { createTaskRequestHandler } from '../src/adapters/http/task-routes.js';
import { createToolAuthorizationRequestHandler } from '../src/adapters/http/tool-authorization-routes.js';
import { ArtifactService } from '../src/application/artifact-service.js';
import { AssistantEventStream } from '../src/application/assistant-event-stream.js';
import { HumanRequestService } from '../src/application/human-request-service.js';
import { InboxService } from '../src/application/inbox-service.js';
import { McpAuthorizationService } from '../src/application/mcp-authorization-service.js';
import { TaskExecutionService } from '../src/application/task-execution-service.js';
import { TaskService } from '../src/application/task-service.js';
import { ToolAuthorizationService } from '../src/application/tool-authorization-service.js';
import { WorkbenchEvents } from '../src/application/workbench-events.js';
import { callPolicy, setCallPolicy } from '../src/modules/mcp/call-policy.js';
import { mcpFingerprint } from '../src/modules/mcp/mcp.js';
import { SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';
import { mcpAt, mcpFixture } from './fixtures/mcp-fixture.js';

async function fixture(t: TestContext, mcp?: McpAuthorizationService, admitAgent?: () => Promise<void>) {
  let current = true;
  const root = await realpath(await mkdtemp(join(tmpdir(), 'device-business-')));
  const store = new SqliteAssistantStore(':memory:');
  const events = new WorkbenchEvents();
  const stream = new AssistantEventStream();
  const tasks = new TaskService({ facts: store.taskFacts, afterCommit() {}, requireProject() {} });
  const execution = new TaskExecutionService({ ...(admitAgent && { admitAgent }), tasks, runs: store.taskRuns, events: stream,
    prepare: async () => assert.fail(), createSession: async () => assert.fail(), runtime: () => assert.fail(),
    settleArtifacts: async () => {} });
  execution.attachScheduler(() => {}, () => {});
  const authorization = new ToolAuthorizationService({ repository: store.toolAuthorizations, eventStream: stream,
    currentCommandId: id => store.taskRuns.bySession(id)?.commandId ?? null, projectOf: () => null,
    rememberBoundary: { homeDir: join(root, 'home'), workRoot: join(root, 'work'), dataDir: join(root, 'data') } });
  const humans = new HumanRequestService({ tasks, runs: store.taskRuns, requests: store.humanRequests, events,
    assistantEvents: stream, execution, authorization, reviewArtifact: async () => assert.fail() });
  const artifacts = new ArtifactService(tasks, store.taskRuns, store.artifacts, humans, root);
  const inbox = new InboxService(humans, authorization, store.inbox, events, undefined, mcp);
  const handlers = [createDailyRequestHandler(store.daily, undefined, tasks),
    createTaskRequestHandler(tasks, execution, humans, undefined, store.daily), createArtifactHandler(artifacts),
    createInboxHandler(inbox, artifacts), createToolAuthorizationRequestHandler({ service: authorization, requireSession() {} })];
  const server = createServer(async (req, res) => {
    let checks = 0;
    if (!req.headers.local) markRemoteRequest(req, {
      current: () => current && (!req.headers.expire || ++checks === 1),
      session(id) {
        const run = store.taskRuns.bySession(id);
        return run ? { kind: 'run', taskId: run.taskId, runId: run.runId } : { kind: 'work' };
      },
    });
    for (const handle of handlers) if (await handle(req, res)) return;
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.close(); server.closeAllConnections(); artifacts.dispose(); humans.dispose(); authorization.dispose(); execution.dispose();
    store.close(); await rm(root, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = (path: string, body?: unknown, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${address.port}/api/${path}`,
    { headers: { 'content-type': 'application/json', ...headers }, ...(body !== undefined && { method: 'POST', body: JSON.stringify(body) }) });
  const issue = (projectId: string | null = null) => store.daily.command({ kind: 'create', commandId: `issue-${projectId}`,
    items: [{ title: '事项', projectId, date: null, time: null, deadline: null, important: false, source: { label: '粘贴', quote: '原句' } }] }).items[0]!;
  const target = join(root, 'outside', 'reports', 'file');
  await mkdir(join(root, 'outside', 'reports'), { recursive: true });
  const ask = (sessionId: string, toolCallId: string) => {
    const workingDirectory = { kind: 'session-temp' as const, path: join(root, 'work') };
    store.sessions.insertIfAbsent({ sessionId, title: '会话', kind: 'work', workspaceId: 'default', createdAt: new Date().toISOString(), workingDirectory });
    store.bindings.insertIfAbsent({ assistantSessionId: sessionId, harness: 'pi', runtimeSessionId: `pi-${sessionId}`,
      runtimeSessionRef: join(root, `${sessionId}.jsonl`), updatedAt: new Date().toISOString() });
    const run = store.taskRuns.bySession(sessionId);
    if (run) store.commands.createAccepted({ assistantSessionId: sessionId, runtimeSessionId: `pi-${sessionId}`, commandId: run.commandId, kind: 'send', payloadFingerprint: run.commandId });
    const result = authorization.authorize({ assistantSessionId: sessionId, toolName: 'read', toolCallId, workingDirectory,
      requestedPath: target, targetPath: target }, new AbortController().signal);
    const { requestId } = authorization.pending()[0]!;
    return { result, direct: `sessions/${sessionId}/authorizations/${requestId}/decision`, inboxPath: `inbox/authorization%3A${requestId}/decision` };
  };
  return { root, store, tasks, api, issue, ask, authorization, revoke() { current = false; } };
}

test('设备转换：无项目、说明、幂等冲突与双向关联；启动失败仍只有一条任务', async t => {
  const { issue, api, tasks } = await fixture(t);
  const { id, revision } = issue();
  const input = { kind: 'convert', commandId: 'convert', title: '标题', projectId: null, id, revision, note: '  补充说明  ' };
  const convert = (patch: object) => api('daily/convert', { ...input, ...patch });
  assert.equal((await api('daily/convert', input, { expire: '1' })).status, 401);
  assert.equal((await convert({ note: '字'.repeat(2001) })).status, 400);
  assert.equal(tasks.list().total, 0);
  const receipt: unknown = await (await convert({})).json();
  assert.ok(Check(DailyConvertReceiptSchema, receipt));
  assert.deepEqual(await (await convert({ note: '补充说明' })).json(), receipt);
  assert.equal((await convert({ note: '另一说明' })).status, 409);
  const task = tasks.get(receipt.createdTaskId);
  assert.equal(task.status, 'idle'); assert.equal(task.projectId, null);
  assert.equal(task.goal, '事项\n\n原话：原句\n\n说明：补充说明');
  const path = `tasks/${task.taskId}`;
  assert.equal((await api(`${path}/control`, { action: 'start', commandId: 'start', revision: task.revision + 1 })).status, 409);
  assert.deepEqual(await (await api(`daily/task-links?ids=${id},missing`)).json(), { links: [{ itemId: id, taskId: task.taskId }] });
  for (const invalid of ['', 'a,,b', 'a%2Fb', Array(101).fill('id').join(',')]) assert.equal((await api(`daily/task-links?ids=${invalid}`)).status, 403);
  const detail: unknown = await (await api(path)).json();
  assert.ok(Check(DeviceTaskDetailSchema, detail)); assert.equal(detail.dailyItemId, id);
  assert.equal(detail.task.status, 'idle'); assert.equal(tasks.list().total, 1);
  assert.equal((await convert({ commandId: 'again', revision: receipt.items[0]!.revision })).status, 409);
});

test('设备只可转换已有事项；锁定项目，未归属事项可指定任务项目但不改原归属', async t => {
  const { issue, api, store } = await fixture(t);
  for (const projectId of ['a', 'b']) store.projects.create({ projectId, name: projectId, defaultConstraints: '',
    createdAt: new Date().toISOString(), directories: [{ kind: 'managed', path: `/test/${projectId}` }] });
  const { id, revision } = issue('a');
  const input = { kind: 'convert', title: '标题', commandId: 'convert', id, revision };
  for (const projectId of [null, 'b']) assert.equal((await api('daily/convert', { ...input, projectId })).status, 409);
  const item = issue();
  const draft = { title: item.title, projectId: null, date: null, time: null, deadline: null, important: false, source: null };
  assert.equal((await api('daily/convert', { kind: 'createWithTask', commandId: 'new', title: '标题', projectId: 'a', draft })).status, 403);
  assert.equal((await api('daily/convert', { ...input, id: item.id, projectId: 'a' })).status, 200);
  assert.equal(store.daily.get(item.id)?.projectId, null);
});

test('设备任务控制只准三种动作；任务运行只读，任务授权只能从 Inbox 决定', async t => {
  const { api, tasks, store, ask, authorization } = await fixture(t);
  const task = tasks.create({ commandId: 'create', title: '任务', goal: '目标' }).task;
  const path = `tasks/${task.taskId}`;
  const control = { commandId: 'control', action: 'start', revision: task.revision };
  assert.equal((await api(`${path}/control`, { ...control, action: 'cancel' })).status, 403);
  assert.equal((await api(`${path}/force-cancel`, control)).status, 403);
  assert.equal((await api(`${path}/control`, control, { expire: '1' })).status, 401);
  assert.equal((await api(`${path}/control`, control)).status, 200);
  const run = store.taskRuns.list(task.taskId)[0]!;
  const { direct, inboxPath, result } = ask(run.sessionId, 'read');
  assert.equal((await api(direct, { decision: 'once' })).status, 403);
  const decision = { commandId: 'decision', revision: 1, decision: 'once' };
  assert.equal((await api(inboxPath, { ...decision, decision: 'session' })).status, 403);
  const detail: unknown = await (await api(path)).json();
  assert.ok(Check(DeviceTaskDetailSchema, detail));
  assert.equal(detail.runs[0]?.sessionId, run.sessionId);
  assert.ok(detail.requests?.some(request => request.kind === 'authorization'));
  const list: unknown = await (await api('tasks')).json();
  assert.ok(Check(TaskListSchema, list));
  assert.doesNotMatch(JSON.stringify([detail, list]), /ownerPid|inputHistory|baseline|directory|outside|reports|childResults|forceCancelScope|pendingToolIds/u);
  assert.equal((await api(inboxPath, decision)).status, 200);
  assert.equal((await result).allowed, true); assert.deepEqual(authorization.listGrants(), []);
});

test('设备与 Inbox 同一授权只有一个终态，不能夹带记住选项；本机仍可记住', async t => {
  const { api, ask, authorization } = await fixture(t);
  const { direct, inboxPath, result } = ask('first', 'read');
  const input = { commandId: 'confirm', revision: 1, decision: 'once' };
  assert.equal((await api(direct.replace('first', 'second'), { decision: 'once' })).status, 404);
  assert.equal((await api(direct, { decision: 'session' })).status, 403);
  for (const patch of [{ decision: 'project' }, { answer: 'session' }, { effects: ['read'] }]) {
    assert.equal((await api(inboxPath, { ...input, ...patch })).status, 403);
  }
  assert.equal((await api(inboxPath, { ...input, options: { remember: true } })).status, 400);
  const responses = await Promise.all([api(direct, { decision: 'deny' }), api(inboxPath, input)]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  assert.equal((await result).allowed, responses[1]!.ok);
  assert.deepEqual(authorization.listGrants(), []);
  const local = ask('another', 'local');
  assert.equal((await api(local.direct, { decision: 'session' }, { local: '1' })).status, 200);
  assert.equal((await local.result).allowed, true); assert.equal(authorization.listGrants().length, 1);
});

test('MCP 请求只准单次决定，拒绝长期策略不消耗命令', async t => {
  const f = mcpFixture(); t.after(() => f.close());
  f.repository.commit('ask', mcpFingerprint('ask'), mcpAt, tx => setCallPolicy(tx, 'service', null, { policy: 'ask' }));
  const permits = new McpAuthorizationService(f.repository, { catalog: () => f.catalog, async verify() {} }, () => {}, () => Date.parse(mcpAt));
  const { api } = await fixture(t, permits);
  const { request } = await permits.request(f.identity, {}); assert.ok(request);
  const decide = (decision: string) => api(`inbox/mcp%3A${request.requestId}/decision`, { commandId: 'choice', revision: 1, decision });
  for (const decision of ['always-service', 'always-tool']) assert.equal((await decide(decision)).status, 403);
  assert.equal((await decide('once')).status, 200);
  assert.equal(permits.get(request.requestId).status, 'allowed');
  assert.equal(callPolicy(f.repository, request.identity.serviceId, request.identity.toolId), 'ask');
  assert.equal(callPolicy(f.repository, request.identity.serviceId, 'another'), 'ask');
});

test('成果：无审核绑定的 submitted 不可见；已交付版本不返回路径，删除任务后拒绝', async t => {
  const { api, tasks, store, root } = await fixture(t);
  const task = tasks.create({ commandId: 'create', title: '任务', goal: '目标' }).task;
  const content = '交付内容';
  const version: ArtifactVersion = { artifactId: 'art', versionId: 'delivered', taskId: task.taskId, runId: 'run', version: 1,
    title: '成果', sourceKind: 'file', sourcePath: 'private-source', fileKey: 'private-key', sha256: createHash('sha256').update(content).digest('hex'),
    size: Buffer.byteLength(content), createdAt: new Date().toISOString(), status: 'accepted', feedback: '', checks: [] };
  await writeFile(join(root, version.fileKey), content);
  store.artifacts.save(version);
  store.artifacts.save({ ...version, versionId: 'candidate', version: 2, status: 'submitted' });
  assert.equal((await api('artifacts/candidate')).status, 404);
  const read = await api('artifacts/delivered'); assert.equal(read.status, 200);
  assert.deepEqual(await read.json(), { version: { ...version, sourcePath: null, fileKey: version.versionId }, content });
  for (const path of [`tasks/${task.taskId}`, `tasks/${task.taskId}/artifacts`]) {
    const body = await (await api(path)).text(); assert.match(body, /delivered/); assert.doesNotMatch(body, /private|candidate/);
  }
  const review = { requestId: 'review', taskId: task.taskId, runId: version.runId, sessionId: null, kind: 'review' as const,
    revision: 2, status: 'answered' as const, question: '审核', artifactVersionId: version.versionId, authorizationRequestId: null,
    decision: 'accept' as const, answer: '', reason: '', createdAt: version.createdAt, updatedAt: version.createdAt };
  store.humanRequests.save(review);
  assert.equal((await api('inbox/review/artifact')).status, 200);
  assert.equal((await api('inbox/review/artifact?child=unbound')).status, 404);
  assert.equal((await api('inbox/review/artifact?versionId=candidate')).status, 403);
  const other = tasks.create({ commandId: 'new', title: '其他任务', goal: '目标' }).task;
  store.humanRequests.save({ ...review, requestId: 'wrong', taskId: other.taskId });
  assert.equal((await api('inbox/wrong/artifact')).status, 404);
  tasks.remove(task.taskId, { commandId: 'delete', revision: task.revision });
  assert.equal((await api('artifacts/delivered')).status, 404);
});

test('异步准入期间设备被撤销，不启动任务、不放行 MCP', async t => {
  const taskApp = await fixture(t, undefined, async () => taskApp.revoke());
  const { task } = taskApp.tasks.create({ commandId: 'new', title: '任务', goal: '目标' });
  const control = { commandId: 'start', revision: task.revision, action: 'start' };
  assert.equal((await taskApp.api(`tasks/${task.taskId}/control`, control)).status, 401);
  assert.equal(taskApp.tasks.get(task.taskId).status, 'idle');
  assert.equal(taskApp.store.taskRuns.list(task.taskId).length, 0);

  const f = mcpFixture(); t.after(() => f.close());
  f.repository.commit('ask', mcpFingerprint('ask'), mcpAt, tx => setCallPolicy(tx, 'service', null, { policy: 'ask' }));
  let onVerify: (() => void) | undefined;
  const permits = new McpAuthorizationService(f.repository, { catalog: () => f.catalog, async verify() { onVerify?.(); } }, () => {}, () => Date.parse(mcpAt));
  const { api, revoke } = await fixture(t, permits);
  const { request } = await permits.request(f.identity, {}); assert.ok(request);
  onVerify = revoke;
  const response = await api(`inbox/mcp%3A${request.requestId}/decision`, { commandId: 'choice', revision: 1, decision: 'once' });
  assert.equal(response.status, 401);
  assert.equal(permits.get(request.requestId).status, 'pending');
});
