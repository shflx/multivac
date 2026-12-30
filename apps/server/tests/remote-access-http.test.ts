import { WebSocket } from 'ws';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer, request, type IncomingMessage } from 'node:http';
import { createServer as createViteServer } from 'vite';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { ASSISTANT_SSE_EVENT_NAME, COORDINATOR_PROJECT_PATH, GLOBAL_ASSISTANT_SESSION_ID, WORKBENCH_SSE_EVENT_NAME, type AssistantPublicEvent } from '@multivac/contracts';
import { createMultivacApplication } from '../src/bootstrap/application.js';
import { openEventStream } from './fixtures/sse-client.js';
import { testApplicationEnvironment } from './fixtures/test-environment.js';
import { pairDevice, testWebRoot } from './fixtures/device-pair.js';

const token = 'fixture-token-with-more-than-32-bytes';
const config = { enabled: true, token, origin: '', host: '0.0.0.0' };
function http(port: number, path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: any }>((resolve, reject) => {
    const outgoing = request({ hostname: '127.0.0.1', port, path, method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers } }, incoming => {
      const chunks: Buffer[] = []; incoming.on('data', chunk => chunks.push(Buffer.from(chunk)));
      incoming.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); resolve({ status: incoming.statusCode ?? 0, headers: incoming.headers, body: text ? JSON.parse(text) : undefined }); });
    });
    outgoing.on('error', reject); outgoing.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
async function fixture(fixedOrigin = true, useDefaultToken = false, mode: 'development' | 'production' = 'production') {
  const base = mode === 'development' ? tmpdir() : resolve('.tmp'); await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'remote-http-'));
  const app = createMultivacApplication({ ...testApplicationEnvironment(root), MULTIVAC_E2E_CONTROL: '1', MULTIVAC_MODE: mode,
    MULTIVAC_REMOTE_ENABLED: '1', ...(useDefaultToken ? {} : { MULTIVAC_REMOTE_TOKEN: token }), MULTIVAC_REMOTE_ORIGIN: '' }, { webRoot: await testWebRoot(root) });
  await app.ready; await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address(); assert.ok(address && typeof address === 'object');
  const port = address.port;
  const host = `100.64.0.8:${port}`, origin = `http://${host}`;
  if (fixedOrigin) app.remoteAccess.configure({ ...app.remoteAccess.settings(), origin });
  const remote = () => ({ host, origin });
  const session = async () => (await pairDevice(port)).session();
  return { app, root, port, session, remote, async close() { app.server.closeAllConnections(); await new Promise<void>(resolve => app.server.close(() => resolve())); await app.close(); await rm(root, { recursive: true, force: true }); } };
}

test('隔离图表只读取已启用入口下的两个公开脚本，不能访问 API 或取得跨域身份', async () => {
  const f = await fixture();
  try {
    const opaque = { origin: 'null', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'script' };
    const path = '/assets/mermaid-frame-abcdef12.js';
    const read = (url: string, headers = {}, method = 'GET') =>
      http(f.port, url, method, undefined, { ...opaque, ...headers });
    // 虚构的哈希应到达静态处理器并返回 404，不依赖本机已完成前端构建。
    for (const host of [`127.0.0.1:${f.port}`, f.remote().host]) {
      for (const kind of ['frame', 'bundle']) {
        const asset = await read(`/assets/mermaid-${kind}-abcdef12.js`, { host });
        assert.equal(asset.status, 404);
        assert.equal(asset.headers['access-control-allow-origin'], undefined);
      }
    }
    for (const url of ['/', '/assets/index-abcdef12.js', '/assets/mermaid-frame.js', path + '?x=1',
      '/api/assistant/session', '/api/host/capabilities', '/api/terminals']) {
      assert.equal((await read(url)).status, 403, url);
    }
    for (const headers of [{ host: 'unknown.example' }, { host: '127.0.0.1:1' }, { origin: 'https://unrelated.example' },
      { 'sec-fetch-mode': 'cors' }, { 'sec-fetch-dest': 'empty' }]) {
      assert.equal((await read(path, headers)).status, 403);
    }
    assert.equal((await read(path, {}, 'POST')).status, 403);
  } finally { await f.close(); }
});

test('远程 HTTP：匿名拒绝、token 不签票、设备越界与正文替换拒绝、本机入口保持', async () => {
  const f = await fixture();
  try {
    assert.equal((await http(f.port, '/api/access', 'GET', undefined, f.remote())).body.authenticated, false);
    assert.equal((await http(f.port, '/api/access', 'GET', undefined, { host: '100.101.102.103:4317' })).status, 403);
    const anonymous = await http(f.port, '/api/assistant/session', 'GET', undefined, f.remote());
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.body.error.code, 'LOGIN_REQUIRED');
    for (const value of ['wrong', token]) {
      const removed = await http(f.port, '/api/access/login', 'POST', { token: value }, f.remote());
      assert.equal(removed.status, 404);
      assert.equal(removed.headers['set-cookie'], undefined);
    }
    const headers = await f.session();
    assert.deepEqual((await http(f.port, '/api/access', 'GET', undefined, headers)).body, { kind: 'device', authenticated: true });
    assert.equal((await http(f.port, '/api/assistant/session', 'GET', undefined, headers)).status, 200);
    assert.equal((await http(f.port, '/api/assistant/page-state', 'GET', undefined, headers)).status, 200);
    assert.equal((await http(f.port, '/api/assistant/model-selection', 'GET', undefined, headers)).status, 200);
    // 本机共享草稿引用其他对象时，远程读取不携带该来源，也不修改本机原状态。
    assert.equal((await http(f.port, '/api/host/capabilities', 'GET', undefined, headers)).status, 403);
    const state = (await http(f.port, '/api/assistant/page-state')).body;
    const foreignQuote = { sourceKind: 'file', sourceSessionId: 'other', sourceFile: { root: '/fixture/foreign', path: 'sensitive.md' }, text: '本机文件引用' };
    assert.equal((await http(f.port, '/api/assistant/page-state', 'PUT', { draft: '', quote: foreignQuote, revision: state.revision, anchorEntryId: null, anchorOffsetPx: 0 })).status, 200);
    const blocked = await http(f.port, '/api/assistant/page-state', 'GET', undefined, headers);
    assert.equal(blocked.status, 409);
    assert.doesNotMatch(JSON.stringify(blocked.body), /本机文件引用|sensitive.md|fixture\/foreign/u);
    assert.deepEqual((await http(f.port, '/api/assistant/page-state')).body.quote, foreignQuote);
    assert.equal((await http(f.port, '/api/tasks', 'GET', undefined, headers)).status, 200);
    for (const path of ['/api/artifacts/version', '/api/sessions/other/session', `/api/sessions/other/images/${'a'.repeat(64)}/content`]) {
      assert.equal((await http(f.port, path, 'GET', undefined, headers)).status, 404, path);
    }
    for (const path of ['/api/task-requests', '/api/tasks/other/runs', '/api/projects', '/api/projects/deleted', '/api/projects/p/delete-preview', '/api/preferences', '/api/processes', '/api/reading/books',
      '/api/terminals', '/api/terminals/list', '/api/terminals/nonexistent/stream', '/api/authorization-grants', '/api/sessions/global-coordinator/session', '/api/sessions/other/files']) {
      assert.equal((await http(f.port, path, 'GET', undefined, headers)).status, 403, path);
    }
    for (const path of ['/api/__e2e/reset', '/api/projects/p/delete', '/api/projects/p/restore', '/api/tasks', '/api/assistant/model-selection/thinking']) assert.equal((await http(f.port, path, 'POST', {}, headers)).status, 403, path);
    assert.equal((await http(f.port, '/api/assistant/model-selection/model', 'POST', {}, headers)).status, 400);
    // Inbox 开放请求事实与原决定入口，不允许记住目录授权。
    const inbox = await http(f.port, '/api/inbox?status=all', 'GET', undefined, headers);
    assert.equal(inbox.status, 200); assert.equal(typeof inbox.body.pendingCount, 'number');
    assert.equal((await http(f.port, '/api/inbox/missing', 'GET', undefined, headers)).status, 404);
    assert.equal((await http(f.port, '/api/inbox/missing/artifact', 'GET', undefined, headers)).status, 404);
    assert.equal((await http(f.port, '/api/inbox/missing/artifact', 'POST', {}, headers)).status, 403);
    assert.equal((await http(f.port, '/api/inbox/missing/decision', 'GET', undefined, headers)).status, 403);
    assert.equal((await http(f.port, '/api/inbox/%E0%A4%A/decision', 'POST', {}, headers)).status, 403);
    for (const decision of ['session', 'project']) {
      const remembered = await http(f.port, '/api/inbox/authorization:missing/decision', 'POST', { commandId: decision, revision: 1, decision }, headers);
      // 决定先按持久请求判定，不根据伪造的 authorization: 前缀推测种类。
      assert.equal(remembered.status, 404, decision); assert.equal(remembered.body.error.code, 'NOT_FOUND');
    }
    assert.equal((await http(f.port, '/api/assistant/turns', 'POST', { commandId: 'other', assistantSessionId: 'other', text: '跨会话', contextRefs: [] }, headers)).status, 403);
    assert.equal((await http(f.port, '/api/assistant/turns/current/cancel', 'POST', { assistantSessionId: 'other' }, headers)).status, 403);
    assert.equal((await http(f.port, '/api/assistant/page-state', 'PUT', { draft: '', quote: foreignQuote, revision: state.revision, anchorEntryId: null, anchorOffsetPx: 0 }, headers)).status, 403);
    assert.equal((await http(f.port, '/api/assistant/page-state', 'PUT', { draft: '', quote: { ...foreignQuote, sourceSessionId: 'other', sourceKind: 'message', sourceFile: undefined, sourceRuntimeEntryId: 'entry', sourceRuntimeSessionId: 'other', sourceRole: 'assistant' }, revision: state.revision, anchorEntryId: null, anchorOffsetPx: 0 }, headers)).status, 403);
    assert.equal((await http(f.port, '/api/assistant/turns', 'POST', { currentView: { panel: 'workspace' } }, headers)).status, 400);
    // 实际契约字段是 view；远程不能伪造本机快照与窗口身份取得终端读取能力。
    for (const panel of ['home', 'workspace']) {
      const forgedView = await http(f.port, '/api/assistant/turns', 'POST', {
        commandId: `forged-terminal-view-${panel}`, assistantSessionId: 'global-coordinator',
        text: '内部工具：list_project_terminals {"projectId":"project"}', contextRefs: [],
        view: { panel, narrow: false, workspace: { workspaceId: 'project', scene: null, terminalId: 'terminal' }, management: null },
      }, { ...headers, 'x-multivac-window-id': 'forged-window' });
      assert.equal(forgedView.status, 403);
    }
    assert.equal((await http(f.port, '/api/assistant/session', 'GET', undefined, { ...headers, origin: 'https://evil.example' })).status, 403);
    const removed = await http(f.port, '/api/access/login?token=forbidden', 'POST', { token }, headers);
    assert.equal(removed.status, 404);
    assert.equal(removed.headers['set-cookie'], undefined);
    // 设备可转换已有事项，但不能打开桌面会话，也不能提交空转换命令。
    assert.equal((await http(f.port, '/api/daily', 'GET', undefined, headers)).status, 200);
    assert.equal((await http(f.port, '/api/daily/session', 'POST', {}, headers)).status, 403);
    assert.equal((await http(f.port, '/api/daily/convert', 'POST', {}, headers)).status, 400);
    const daily = await http(f.port, '/api/assistant/turns', 'POST', {
      commandId: 'remote-daily-query', assistantSessionId: GLOBAL_ASSISTANT_SESSION_ID,
      text: '内部工具：list_daily_items', contextRefs: [],
    }, headers);
    assert.equal(daily.body.terminalOutcome, 'succeeded', JSON.stringify(daily.body));
    const session = (await http(f.port, '/api/assistant/session', 'GET', undefined, headers)).body;
    const desktop = (await http(f.port, '/api/assistant/session')).body;
    assert.equal(desktop.toolExecutions.find((tool: { commandId: string }) => tool.commandId === 'remote-daily-query').status, 'failed');
    assert.equal(session.toolExecutions.some((tool: { commandId: string }) => tool.commandId === 'remote-daily-query'), false);
    assert.match(session.messages.at(-1).text, /设备对话不支持此操作/u);
    // 默认local入口仍由真实回环对端和原本地Host/Origin判断，范围外接口本机可用。
    assert.equal((await http(f.port, '/api/tasks')).status, 200);
    assert.equal((await http(f.port, '/api/inbox')).status, 200);
    assert.equal((await http(f.port, '/api/access')).body.kind, 'local');
  } finally { await f.close(); }
});

test('真实配对：匿名业务、设备管理边界和设备轮次的内部工具', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const local = (path: string, body: unknown) => http(f.port, `/api/${path}`, 'POST', body);
  assert.equal((await local('sessions', { sessionId: 'ordinary', title: '工作' })).status, 201);
  const analysis = await local('analysis', { name: '分析' });
  assert.equal(analysis.status, 201);
  assert.ok(analysis.body.conversationId);
  const device = await f.session();
  const routes = [
    'GET preferences', 'GET model-access', 'POST model-access/api-key', 'GET sessions/ordinary/files',
    'GET sessions/ordinary/git/status', 'PATCH projects/p', 'GET projects/p/directory-files', 'GET workspaces',
    'GET mobile/devices', 'POST mobile/pairing-qr', 'POST mobile/devices/id/revoke', 'POST sessions',
    'POST sessions/ordinary/reset', 'POST sessions/ordinary/archive', 'POST sessions/ordinary/model-selection/model',
    'GET reading/discussions', 'GET notes', 'GET analysis', 'POST terminals/list', 'GET authorization-grants',
  ];
  for (const entry of [...routes, 'GET assistant/session', 'GET inbox', 'GET daily', 'GET tasks', 'GET sessions/ordinary/session']) {
    const [method, path] = entry.split(' ');
    const send = (headers: Record<string, string>) => http(f.port, `/api/${path}`, method, method === 'GET' ? undefined : {}, headers);
    // 配对管理与终端先核对本机来源，不进入业务鉴权。
    assert.equal((await send(f.remote())).status, /^(mobile|terminals)\//u.test(path!) ? 403 : 401, entry);
    assert.equal((await send(device)).status, routes.includes(entry) ? 403 : 200, entry);
  }
  const note = await local('notes', { commandId: 'create-note', id: 'private-note', title: '笔记', body: '仅本机可读' });
  assert.equal(note.status, 200);
  const book = await local('reading/books', { commandId: 'import', title: '书籍', author: '', format: 'txt', text: '仅本机可读。' });
  assert.equal(book.status, 200);
  const noteRoot = await local('notes/private-note/companion', {});
  const bookRoot = await local(`reading/books/${book.body.id}/companion`, {});
  for (const id of [analysis.body.conversationId, noteRoot.body.sessionId, bookRoot.body.sessionId]) {
    assert.ok(id);
    assert.equal((await http(f.port, `/api/sessions/${id}/session`, 'GET', undefined, device)).status, 404);
    assert.equal((await http(f.port, `/api/sessions/${id}/events?after=0&until=1`, 'GET', undefined, device)).status, 404);
  }
  const { task } = f.app.tasks.create({ commandId: 'input', title: '原件', goal: '读取' });
  const file = await f.app.taskAttachments.upload({ taskId: task.taskId }, '00000000-0000-4000-8000-000000000001', 'private.txt', Buffer.from('PRIVATE_INPUT'));
  for (const [tool, args] of [['read_task_attachment', { taskId: task.taskId, attachmentId: file.id }], ['read_terminal_screen', { terminalId: 'terminal' }]] as const) {
    const commandId = `device-${tool}`;
    const result = await http(f.port, '/api/sessions/ordinary/turns', 'POST', { commandId, assistantSessionId: 'ordinary',
      text: `内部工具：${tool} ${JSON.stringify(args)}`, contextRefs: [] }, device);
    assert.equal(result.status, 200);
    const session = (await http(f.port, '/api/sessions/ordinary/session', 'GET', undefined, device)).body;
    assert.match(session.messages.at(-1).text, /设备对话不支持此操作/u);
    assert.doesNotMatch(JSON.stringify(session), /PRIVATE_INPUT/u);
  }
});

test('只有本机桌面能读写循环；手机和已登录同源远程只可拉取', async () => {
  const f = await fixture();
  try {
    const local = `http://127.0.0.1:${f.port}`;
    const remote = await f.session();
    const mobile = { origin: local, 'sec-ch-ua-mobile': '?1' };
    const view = '/api/inbox?view=cycle&status=all';
    const path = '/api/inbox/pull';
    const command = { action: 'disable', revision: 1 };
    for (const headers of [remote, mobile, { origin: local, 'user-agent': 'iPhone' }]) {
      assert.equal((await http(f.port, '/api/focus-cycle/statistics?timeZone=UTC', 'GET', undefined, headers)).status, 403);
      assert.equal((await http(f.port, '/api/focus-cycle', 'GET', undefined, headers)).status, 403);
      assert.equal((await http(f.port, '/api/focus-cycle', 'POST', command, headers)).status, 403);
    }
    assert.equal((await http(f.port, path, 'POST', { revision: 1 }, f.remote())).status, 401);
    assert.equal((await http(f.port, path, 'POST', { revision: 1 }, { ...remote, origin: 'https://other.example' })).status, 403);
    assert.equal((await http(f.port, path, 'POST', command, remote)).status, 400);
    for (const [index, headers] of [remote, mobile].entries()) {
      const task = f.app.tasks.create({ commandId: `create-${index}`, title: '移动端', goal: '核对' }).task;
      f.app.humanRequests.create(task.taskId, 'clarification', '问题', `ask-${index}`);
      const before = (await http(f.port, view, 'GET', undefined, headers)).body;
      assert.equal(before.pull.hasUnpulled, true);
      assert.deepEqual(Object.keys(before.pull).sort(), ['enabled', 'hasUnpulled', 'lastPulledAt', 'revision']);
      assert.equal(before.pendingCount, index);
      assert.deepEqual((await http(f.port, path, 'POST', { revision: before.pull.revision }, headers)).body, { revision: index + 2 });
      const after = (await http(f.port, view, 'GET', undefined, headers)).body;
      assert.equal(after.pendingCount, index + 1);
      assert.deepEqual(after, (await http(f.port, view)).body);
    }
  } finally { await f.close(); }
});

test('语音设置限本机，远程登录后只开放状态和转写', async () => {
  const f = await fixture();
  try {
    const status = '/api/speech/status';
    const settings = '/api/speech-settings';
    assert.equal((await http(f.port, status, 'GET', undefined, f.remote())).status, 401);
    const headers = await f.session();
    assert.equal((await http(f.port, status, 'GET', undefined, headers)).body.available, false);
    assert.equal((await http(f.port, '/api/speech/transcriptions', 'POST', {}, headers)).status, 415);
    assert.equal((await http(f.port, settings, 'GET', undefined, headers)).status, 403);
    assert.equal((await http(f.port, settings, 'PUT', {}, headers)).status, 403);
    const input = { revision: 0, provider: 'deepseek', enabled: true, apiKey: 'fixture-speech-key' };
    const saved = await http(f.port, settings, 'PUT', input);
    assert.equal(saved.status, 200);
    assert.equal(saved.body.configured, true);
    assert.doesNotMatch(JSON.stringify(saved.body), /fixture-speech-key/u);
    assert.equal((await http(f.port, status, 'GET', undefined, headers)).body.available, true);
    assert.equal((await http(f.port, settings, 'PUT', input)).status, 409);
    const disabled = await http(f.port, settings, 'PUT', { revision: 1, provider: 'deepseek', enabled: false });
    assert.equal(disabled.body.configured, true);
    assert.equal((await http(f.port, status)).body.available, false);
    const cleared = await http(f.port, settings, 'PUT', { revision: 2, provider: 'deepseek', enabled: false, clearKey: true });
    assert.equal(cleared.body.configured, false);
    assert.equal((await http(f.port, status)).body.available, false);
  } finally { await f.close(); }
});

test('远程 Inbox 读取请求绑定的固定成果并经原服务保存修改意见', { skip: process.platform === 'win32' }, async () => {
  const f = await fixture();
  try {
    assert.equal((await http(f.port, '/api/inbox', 'GET', undefined, f.remote())).status, 401);
    const task = f.app.tasks.create({ commandId: 'inbox-artifact-task', title: '手机核对成果', goal: '核对固定正文', acceptance: true }).task;
    await f.app.taskExecution.control(task.taskId, { commandId: 'inbox-artifact-start', revision: task.revision, action: 'start' });
    await f.app.taskExecution.idle();
    const run = f.app.tasks.detail(task.taskId).runs![0]!;
    const version = await f.app.artifacts.submit(task.taskId, { commandId: 'inbox-artifact-first', revision: f.app.tasks.get(task.taskId).revision, runId: run.runId, title: '固定成果', text: '第一版固定正文' });
    const review = f.app.humanRequests.list(task.taskId).find(item => item.kind === 'review' && item.status === 'pending')!;
    const path = `/api/inbox/${encodeURIComponent(review.requestId)}`;
    assert.equal((await http(f.port, `${path}/artifact`, 'GET', undefined, f.remote())).status, 401);
    const headers = await f.session();
    const item = (await http(f.port, path, 'GET', undefined, headers)).body.item;
    assert.equal(item.artifactVersionId, version.versionId);
    assert.match(item.sourceLabel, /手机核对成果/u);
    const content = await http(f.port, `${path}/artifact`, 'GET', undefined, headers);
    assert.equal(content.status, 200); assert.equal(content.body.content, '第一版固定正文');
    assert.equal(content.body.version.versionId, version.versionId);
    assert.equal((await http(f.port, `${path}/artifact?versionId=other`, 'GET', undefined, headers)).status, 403);
    const delivered = await http(f.port, `/api/artifacts/${version.versionId}`, 'GET', undefined, headers);
    assert.equal(delivered.status, 200);
    assert.equal(delivered.body.content, '第一版固定正文');
    const saved = await http(f.port, `${path}/state`, 'POST', { revision: item.state.revision, draft: '补充来源日期', seen: true }, headers);
    assert.equal(saved.status, 200); assert.equal(saved.body.state.draft, '补充来源日期');
    const decision = { commandId: 'inbox-artifact-changes', revision: item.revision, decision: 'changes', answer: '补充来源日期' };
    assert.equal((await http(f.port, `${path}/decision`, 'POST', decision, headers)).status, 200);
    const answered = f.app.humanRequests.list(task.taskId).find(item => item.requestId === review.requestId)!;
    assert.equal(answered.status, 'answered'); assert.equal(answered.decision, 'changes'); assert.equal(answered.answer, '补充来源日期');
    assert.equal(f.app.artifacts.get(version.versionId).status, 'changes');
    assert.equal((await http(f.port, `${path}/decision`, 'POST', decision, headers)).status, 200);
    assert.equal((await http(f.port, `${path}/artifact`, 'GET', undefined, headers)).body.content, '第一版固定正文');
    assert.equal((await http(f.port, '/api/tasks', 'GET', undefined, headers)).status, 200);
    assert.equal((await http(f.port, '/api/tasks', 'POST', {}, headers)).status, 403);
  } finally { await f.app.taskExecution.idle(); await f.close(); }
});

test('未配置 token 时自动生成的凭据不能登录，身份与远程接口不返回 token', async () => {
  const f = await fixture(false, true);
  try {
    const generated = f.app.remoteAccess.settings().token;
    assert.match(generated, /^[a-f0-9]{64}$/u);
    const identity = await http(f.port, '/api/access', 'GET', undefined, f.remote());
    assert.equal(identity.body.authenticated, false);
    assert.equal(JSON.stringify(identity.body).includes(generated), false);
    const login = await http(f.port, '/api/access/login', 'POST', { token: generated }, f.remote());
    assert.equal(login.status, 404);
    assert.equal(JSON.stringify(login.body).includes(generated), false);
    assert.equal(login.headers['set-cookie'], undefined);
    const headers = await f.session();
    assert.equal(headers.cookie.includes(generated), false);
    const session = await http(f.port, '/api/assistant/session', 'GET', undefined, headers);
    assert.equal(session.status, 200);
    assert.equal(JSON.stringify(session.body).includes(generated), false);
    assert.equal((await http(f.port, '/api/access/token', 'GET', undefined, headers)).status, 403);
  } finally { await f.close(); }
});

test('省略 origin 时局域网、Tailscale IP/域名与 IPv6 分别校验设备票的 Host 与同源', async () => {
  const f = await fixture(false);
  const logins: Array<{ host: string; cookie: string }> = [];
  try {
    for (const entry of ['http://192.168.1.10:4317', 'http://100.101.102.103:4317',
      'http://multivac-device.example.ts.net:4317', 'https://multivac-device.example.ts.net',
      'http://[fd7a:115c:a1e0::1]:4317']) {
      const host = new URL(entry).host;
      const navigation = { host };
      const writes = { host, origin: entry };
      assert.deepEqual((await http(f.port, '/api/access', 'GET', undefined, navigation)).body,
        { kind: 'remote', authenticated: false, remoteEnabled: true });
      assert.equal((await http(f.port, '/api/assistant/session', 'GET', undefined, navigation)).status, 401);
      assert.equal((await http(f.port, '/api/access/login', 'POST', { token: 'wrong' }, writes)).status, 404);
      assert.equal((await http(f.port, '/api/access/login', 'POST', { token }, navigation)).status, 403);
      assert.equal((await http(f.port, '/api/access/login', 'POST', { token }, { host, origin: 'https://evil.example' })).status, 403);
      const login = await http(f.port, '/api/access/login', 'POST', { token }, writes);
      assert.equal(login.status, 404);
      assert.equal(login.headers['set-cookie'], undefined);
      // 原生配对只支持实际监听端口的 HTTP；在签票层单测其他端口与 HTTPS 的 Cookie 绑定。
      const paired = await f.session();
      const device = f.app.remoteAccess.identify({ headers: paired, method: 'GET' } as IncomingMessage);
      assert.ok(device?.kind === 'device');
      const ticket = f.app.remoteAccess.issueDevice({ headers: writes, method: 'POST' } as IncomingMessage, device.deviceId, device.generation);
      assert.ok(ticket);
      const setCookie = ticket.cookie;
      assert.match(setCookie, /HttpOnly; SameSite=Strict/u);
      assert.equal(setCookie.includes('; Secure'), entry.startsWith('https:'));
      const cookie = setCookie.split(';')[0]!;
      logins.push({ host, cookie });
      assert.equal((await http(f.port, '/api/access', 'GET', undefined, { host, cookie })).body.authenticated, true);
      const headers = { ...writes, cookie };
      const state = await http(f.port, '/api/assistant/page-state', 'GET', undefined, headers);
      assert.equal(state.status, 200);
      assert.equal((await http(f.port, '/api/assistant/page-state', 'PUT', {
        ...state.body, draft: `入口 ${host} 的草稿`,
      }, headers)).status, 200);
      assert.equal((await http(f.port, '/api/tasks', 'GET', undefined, headers)).status, 200);
      assert.equal((await http(f.port, '/api/tasks', 'POST', {}, headers)).status, 403);
      const otherProtocol = entry.startsWith('https:') ? 'http:' : 'https:';
      assert.equal((await http(f.port, '/api/assistant/session', 'GET', undefined, {
        host, cookie, origin: `${otherProtocol}//${host}`,
      })).status, 401);
      assert.equal((await http(f.port, '/api/assistant/page-state', 'PUT', {
        ...state.body, draft: '跨源写入',
      }, { host, cookie, origin: 'https://evil.example' })).status, 403);
      assert.equal((await http(f.port, '/api/access/login', 'POST', { token }, { host, origin: `${entry}/` })).status, 403);
    }
    // 即使手动复制 cookie，也不能把一个入口的登录复用到另一个主机/端口。
    for (const login of logins.slice(1)) {
      assert.equal((await http(f.port, '/api/access', 'GET', undefined, { host: login.host, cookie: logins[0]!.cookie })).body.authenticated, false);
    }
    for (const host of ['localhost:4317', '127.0.0.1:4317', '192.168.1.10:4317/path', 'user@192.168.1.10:4317']) {
      const result = await http(f.port, '/api/access', 'GET', undefined, { host, cookie: logins[0]!.cookie });
      assert.equal(result.status, 403);
    }
    assert.equal((await http(f.port, '/api/access')).body.kind, 'local');
    const login = logins[0]!;
    assert.equal((await http(f.port, '/api/access/logout', 'POST', undefined, {
      host: login.host, origin: `http://${login.host}`, cookie: login.cookie,
    })).status, 200);
    assert.equal((await http(f.port, '/api/access', 'GET', undefined, login)).body.authenticated, false);
    assert.equal((await http(f.port, '/api/access', 'GET', undefined, logins[1]!)).body.authenticated, true);
    assert.equal((await http(f.port, '/api/access', 'GET', undefined, {
      host: '100.101.102.103:4318', cookie: logins[1]!.cookie,
    })).body.authenticated, false);
    f.app.remoteAccess.configure({ ...config, origin: '', token: `${token}-new` });
    assert.equal((await http(f.port, '/api/access', 'GET', undefined, logins[1]!)).body.authenticated, false);
    f.app.remoteAccess.configure({ ...config, origin: '', enabled: false });
    assert.equal((await http(f.port, '/api/access', 'GET', undefined, logins[1]!)).status, 403);
  } finally { await f.close(); }
});

test('开发代理保留局域网身份：关闭时拒绝，启用后要求登录且草稿可保存，本机入口保持', async t => {
  const f = await fixture(true, false, 'development');
  t.after(() => f.close());
  const vite = await createViteServer({
    root: fileURLToPath(new URL('../../web', import.meta.url)),
    configFile: fileURLToPath(new URL('../../web/vite.config.ts', import.meta.url)),
    // 直接加载配置，让只读项目也能验证真实代理，不在依赖目录写配置副本。
    configLoader: 'native', cacheDir: join(f.root, 'vite-cache'),
    // 本用例只验证 API 代理，无需启动前端依赖扫描。
    optimizeDeps: { noDiscovery: true, include: [] },
    server: {
      middlewareMode: true, hmr: false,
      proxy: { '/api': { target: `http://127.0.0.1:${f.port}` } },
    },
  });
  t.after(() => vite.close());
  const proxy = createServer(vite.middlewares);
  try {
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
    const address = proxy.address(); assert.ok(address && typeof address === 'object');
    const port = address.port;
    const { host: lanHost, origin: lanOrigin } = f.remote();
    // 浏览器同源 GET 通常不带 Origin，不能因为代理的回环连接获得本机身份。
    const navigation = { host: lanHost };
    const writeHeaders = { ...navigation, origin: lanOrigin };
    f.app.remoteAccess.configure({ ...config, enabled: false });
    assert.equal((await http(port, '/api/access', 'GET', undefined, navigation)).status, 403);
    assert.equal((await http(port, '/api/tasks', 'GET', undefined, navigation)).status, 403);
    f.app.remoteAccess.configure({ ...config, origin: lanOrigin });
    assert.deepEqual((await http(port, '/api/access', 'GET', undefined, navigation)).body,
      { kind: 'remote', authenticated: false, remoteEnabled: true });
    assert.equal((await http(port, '/api/assistant/session', 'GET', undefined, navigation)).status, 401);
    for (const value of ['wrong', token]) {
      const removed = await http(port, '/api/access/login', 'POST', { token: value }, writeHeaders);
      assert.equal(removed.status, 404);
      assert.equal(removed.headers['set-cookie'], undefined);
    }
    const headers = await f.session();
    assert.deepEqual((await http(port, '/api/access', 'GET', undefined, headers)).body, { kind: 'device', authenticated: true });
    const state = await http(port, '/api/assistant/page-state', 'GET', undefined, headers);
    assert.equal(state.status, 200);
    assert.equal((await http(port, '/api/assistant/page-state', 'PUT', {
      ...state.body, draft: '局域网代理草稿',
    }, headers)).status, 200);
    assert.equal((await http(port, '/api/assistant/page-state', 'GET', undefined, headers)).body.draft, '局域网代理草稿');
    assert.equal((await http(port, '/api/tasks', 'GET', undefined, headers)).status, 200);
    assert.equal((await http(port, '/api/tasks', 'POST', {}, headers)).status, 403);
    // 任意回环代理端口不自动成为本机入口；开发只登记固定的浏览器 Host。
    assert.equal((await http(port, '/api/access')).status, 403);
    assert.equal((await http(port, '/api/access', 'GET', undefined, { host: '127.0.0.1:5173' })).body.kind, 'local');
    assert.equal((await http(port, '/api/tasks', 'GET', undefined, { host: '127.0.0.1:5173' })).status, 200);
    assert.equal((await http(f.port, '/api/access')).body.kind, 'local');
  } finally {
    proxy.closeAllConnections();
    await new Promise<void>(resolve => proxy.close(() => resolve()));
  }
});

test('远程HTTP/SSE：实时与回放/JSON补漏一致，退出/轮换/关闭使既有连接及旧cookie失效', async () => {
  const f = await fixture(); const streams: Array<ReturnType<typeof openEventStream>> = [];
  try {
    assert.equal((await http(f.port, '/api/sessions', 'POST', { sessionId: 'remote-other', title: '其他会话' })).status, 201);
    await http(f.port, '/api/sessions/remote-other/session');
    assert.equal((await http(f.port, '/api/sessions', 'POST', { sessionId: 'hidden-work', title: '归档前' })).status, 201);
    assert.equal((await http(f.port, '/api/sessions/hidden-work/session')).status, 200);
    const start = (await http(f.port, '/api/assistant/session')).body.eventCursor as string;
    const produce = async (sessionId: string, label: string) => {
      const result = await http(f.port, '/api/__e2e/assistant/events/body', 'POST', { sessionId, messageId: `remote-${label}`, delta: label });
      assert.equal(result.status, 200); return result.body.cursor as string;
    };
    const hidden = await produce('hidden-work', 'outside-replay');
    assert.equal((await http(f.port, '/api/sessions/hidden-work/archive', 'POST')).status, 200);
    const workFirst = await produce('remote-other', 'work-replay');
    const first = await produce(GLOBAL_ASSISTANT_SESSION_ID, 'global-replay');
    const phone = await pairDevice(f.port);
    const headers = await phone.session();
    assert.equal((await http(f.port, '/api/sessions/hidden-work/session', 'GET', undefined, headers)).status, 404);
    const open = () => { const stream = openEventStream(f.port, `/api/events?after=${start}&windowId=remote-window`, headers); streams.push(stream); return stream; };
    const one = open(); const two = open(); assert.equal((await one.response).status, 200); assert.equal((await two.response).status, 200);
    const local = openEventStream(f.port, `/api/events?after=${start}&windowId=local-window`); streams.push(local); await local.response;
    assert.equal((await http(f.port, '/api/focus-cycle', 'POST', { action: 'disable', revision: 1 },
      { origin: `http://127.0.0.1:${f.port}` })).status, 200);
    await local.waitFor(messages => messages.some(item => item.data.type === 'focus-cycle.changed'));
    const workLast = await produce('remote-other', 'work-live');
    await http(f.port, '/api/sessions/remote-other', 'PATCH', { title: '工作台变更' });
    await local.waitFor(messages => messages.some(item => item.event === WORKBENCH_SSE_EVENT_NAME && item.data.type === 'session.changed'));
    const workbenchFrames = (stream: ReturnType<typeof openEventStream>) => stream.named(WORKBENCH_SSE_EVENT_NAME);
    const connected = { id: undefined, event: WORKBENCH_SSE_EVENT_NAME, data: { type: 'workbench.connected', seq: 1, windowId: null } };
    const refresh = (seq: number) => ({ id: undefined, event: WORKBENCH_SSE_EVENT_NAME, data: { type: 'coordinator-project.changed', seq } });
    const initialFrames = [connected, refresh(2), refresh(3)];
    assert.equal((await http(f.port, COORDINATOR_PROJECT_PATH, 'GET', undefined, f.remote())).status, 401);
    assert.equal((await http(f.port, '/api/sessions/remote-other/project-association', 'GET', undefined, headers)).status, 403);
    const linkedProject = (await http(f.port, '/api/projects', 'POST', { name: '远程关联项目' })).body.project;
    const link = { commandId: 'remote-link', revision: 0, projectId: linkedProject.projectId };
    assert.equal((await http(f.port, COORDINATOR_PROJECT_PATH, 'PUT', link, { ...headers, origin: 'https://evil.example' })).status, 403);
    assert.equal((await http(f.port, COORDINATOR_PROJECT_PATH, 'PUT', link, headers)).status, 200);
    assert.deepEqual((await http(f.port, COORDINATOR_PROJECT_PATH, 'GET', undefined, headers)).body, {
      revision: 1, project: { projectId: linkedProject.projectId, name: linkedProject.name, status: 'available' },
      projects: [{ projectId: linkedProject.projectId, name: linkedProject.name }],
    });
    await one.waitFor(() => workbenchFrames(one).length >= initialFrames.length);

    const privateTitle = '关联之间仅本机可见的会话改名';
    assert.equal((await http(f.port, '/api/sessions/remote-other', 'PATCH', { title: privateTitle })).status, 200);
    await local.waitFor(messages => messages.some(item => item.event === WORKBENCH_SSE_EVENT_NAME &&
      item.data.type === 'session.changed' && item.data.session.title === privateTitle));
    const projectPath = `/api/projects/${linkedProject.projectId}`;
    const defaultConstraints = '仅本机可见的项目默认约束';
    assert.equal((await http(f.port, projectPath, 'PATCH', { defaultConstraints })).status, 200);
    await local.waitFor(messages => messages.some(item => item.event === WORKBENCH_SSE_EVENT_NAME &&
      item.data.type === 'workspace.changed' && item.data.workspace.project?.defaultConstraints === defaultConstraints));
    const name = '远程可见的项目新名称';
    assert.equal((await http(f.port, projectPath, 'PATCH', { name })).status, 200);
    assert.equal((await http(f.port, COORDINATOR_PROJECT_PATH, 'GET', undefined, headers)).body.project.name, name);
    assert.equal((await http(f.port, COORDINATOR_PROJECT_PATH, 'PUT', { commandId: 'local-unlink', revision: 1, projectId: null })).status, 200);

    const create = { kind: 'create', commandId: 'daily-sse', items: [{ title: '只发失效', date: null, time: null,
      deadline: null, important: false, projectId: null, source: null }] };
    for (const source of [headers, {}]) assert.equal((await http(f.port, '/api/daily', 'POST', create, source)).status, 200);
    const last = await produce(GLOBAL_ASSISTANT_SESSION_ID, 'global-live');
    for (const stream of [one, two]) {
      await stream.waitFor(messages => messages.some(item => item.event === ASSISTANT_SSE_EVENT_NAME && item.id === last));
      const received = stream.named(ASSISTANT_SSE_EVENT_NAME);
      assert.deepEqual(received.map(item => item.id), [workFirst, first, workLast, last]);
      assert.deepEqual(received.map(item => (item.data as AssistantPublicEvent).assistantSessionId),
        ['remote-other', GLOBAL_ASSISTANT_SESSION_ID, 'remote-other', GLOBAL_ASSISTANT_SESSION_ID]);
      assert.doesNotMatch(JSON.stringify(stream.messages), /hidden-work|outside-replay/u);
      assert.deepEqual(workbenchFrames(stream), [...initialFrames, refresh(4), refresh(5),
        { id: undefined, event: WORKBENCH_SSE_EVENT_NAME, data: { type: 'daily.changed', seq: 6 } }]);
    }
    assert.equal((await http(f.port, COORDINATOR_PROJECT_PATH, 'GET', undefined, headers)).body.project, null);
    assert.ok(!JSON.stringify(one.messages).includes(linkedProject.projectId));
    if (process.platform === 'darwin' && process.arch === 'arm64') {
      const project = (await http(f.port, '/api/projects', 'POST', { name: '终端远程隔离' })).body.project;
      const terminal = f.app.terminals.create({ projectId: project.projectId, preset: { kind: 'custom', executable: '/bin/echo', argv: ['TERMINAL-PRIVATE-OUTPUT'] }, size: { cols: 80, rows: 24 } });
      await local.waitFor(messages => messages.some(item => item.event === WORKBENCH_SSE_EVENT_NAME && item.data.type === 'terminal.changed'));
      assert.equal((await http(f.port, '/api/terminals/list', 'POST', { workspaceId: 'default' }, headers)).status, 403);
      assert.equal((await http(f.port, '/api/terminals', 'POST', { workspaceId: 'default', preset: { kind: 'blank' }, size: { cols: 80, rows: 24 } }, headers)).status, 403);
      assert.equal((await http(f.port, `/api/terminals/${terminal.terminalId}/get`, 'POST', {}, headers)).status, 403);
      const socket = new WebSocket(`ws://127.0.0.1:${f.port}/api/terminals/${terminal.terminalId}/stream`, { headers });
      await new Promise<void>((resolve, reject) => {
        socket.on('unexpected-response', (_request, response) => { assert.equal(response.statusCode, 403); response.resume(); socket.terminate(); resolve(); });
        socket.on('open', () => { socket.terminate(); reject(new Error('远程登录不应升级终端连接')); }); socket.on('error', () => {});
      });
      assert.ok(!JSON.stringify(one.messages).includes(terminal.terminalId));
      assert.ok(workbenchFrames(one).every(item => ['workbench.connected', 'coordinator-project.changed', 'daily.changed'].includes(item.data.type)));
    }
    assert.ok(local.named(ASSISTANT_SSE_EVENT_NAME).some(item => item.data.assistantSessionId === 'remote-other'));
    assert.ok(local.named(ASSISTANT_SSE_EVENT_NAME).some(item => item.id === hidden));
    const workReplay = await http(f.port, `/api/sessions/remote-other/events?after=${start}&until=${last}`, 'GET', undefined, headers);
    assert.deepEqual(workReplay.body.events.map((event: AssistantPublicEvent) => event.cursor), [workFirst, workLast]);
    const replay = await http(f.port, `/api/assistant/events?after=${start}&until=${last}`, 'GET', undefined, headers);
    assert.deepEqual(replay.body.events.map((event: AssistantPublicEvent) => event.cursor), [first, last]);
    assert.equal((await http(f.port, '/api/access/logout', 'POST', undefined, headers)).status, 200);
    await Promise.all([one.waitForEnd(), two.waitForEnd()]); assert.equal(local.isEnded(), false);
    assert.equal((await http(f.port, '/api/assistant/session', 'GET', undefined, headers)).status, 401);
    const oldReconnect = openEventStream(f.port, `/api/events?after=${last}`, headers); streams.push(oldReconnect); assert.equal((await oldReconnect.response).status, 401);
    const renewed = await phone.session();
    const rotated = openEventStream(f.port, `/api/events?after=${last}`, renewed);
    streams.push(rotated); assert.equal((await rotated.response).status, 200);
    await rotated.waitFor(() => workbenchFrames(rotated).length > 0);
    assert.deepEqual(workbenchFrames(rotated), [connected]);
    const nextConfig = { ...f.app.remoteAccess.settings(), token: `${token}-new` };
    f.app.remoteAccess.configure(nextConfig); await rotated.waitForEnd();
    assert.equal((await http(f.port, '/api/assistant/session', 'GET', undefined, renewed)).status, 401);
    await assert.rejects(phone.session());
    const next = await f.session();
    const closing = openEventStream(f.port, `/api/events?after=${last}`, next);
    streams.push(closing); assert.equal((await closing.response).status, 200);
    f.app.remoteAccess.configure({ ...nextConfig, enabled: false }); await closing.waitForEnd();
    assert.equal((await http(f.port, '/api/access', 'GET', undefined, next)).status, 403);
    assert.equal((await http(f.port, '/api/tasks')).status, 200);
  } finally { for (const stream of streams) stream.close(); await f.close(); }
});

test('已登录的远程轮次经现有工具创建和启动任务', { skip: process.platform === 'win32' }, async () => {
  const f = await fixture();
  try {
    const headers = await f.session();
    const send = async (commandId: string, tool: string, input: unknown) => {
      const response = await http(f.port, '/api/assistant/turns', 'POST', {
        commandId, assistantSessionId: GLOBAL_ASSISTANT_SESSION_ID, contextRefs: [],
        text: `内部工具：${tool} ${JSON.stringify(input)}`,
      }, headers);
      assert.ok([200, 202].includes(response.status), JSON.stringify(response.body));
    };
    await send('remote-task-create', 'create_task', { title: '手机试办任务', goal: '整理一段测试摘要' });
    const deadline = Date.now() + 5000;
    let created = await http(f.port, '/api/assistant/commands/remote-task-create', 'GET', undefined, headers);
    while (created.body.status !== 'terminal' && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
      created = await http(f.port, '/api/assistant/commands/remote-task-create', 'GET', undefined, headers);
    }
    assert.equal(created.body.receipt?.terminalOutcome, 'succeeded');
    const task = f.app.tasks.list({ query: '手机试办任务' }).tasks[0]!;
    assert.equal(task.goal, '整理一段测试摘要');
    assert.equal(task.status, 'idle');
    assert.equal((await http(f.port, '/api/__e2e/assistant/prompt-completion/arm', 'POST', {})).status, 200);
    await send('remote-task-start', 'control_task', { taskId: task.taskId, revision: task.revision, action: 'start' });
    const runningDeadline = Date.now() + 5000;
    while (f.app.tasks.get(task.taskId).status !== 'running' && Date.now() < runningDeadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(f.app.tasks.get(task.taskId).status, 'running');
    assert.equal(f.app.tasks.detail(task.taskId).runs?.length, 1);
    const list = await http(f.port, '/api/tasks', 'GET', undefined, headers);
    assert.equal(list.status, 200);
    assert.ok(list.body.tasks.some((item: { taskId: string }) => item.taskId === task.taskId));
    assert.equal((await http(f.port, '/api/tasks', 'POST', {}, headers)).status, 403);
  } finally {
    await http(f.port, '/api/__e2e/assistant/prompt-completion/release', 'POST', {});
    await f.app.taskExecution.idle();
    await f.close();
  }
});

test('提议仅本机可读，设备带条件请求也不能命中，失效票须重新认证', async () => {
  const f = await fixture();
  try {
    const headers = await f.session();
    const path = '/api/assistant/proposals';
    assert.equal((await http(f.port, path)).status, 200);
    for (const condition of [{}, { 'if-none-match': '*' }, { 'if-none-match': 'W/"old"' }] as const) {
      const denied = await http(f.port, path, 'GET', undefined, { ...headers, ...condition });
      assert.equal(denied.status, 403);
      assert.equal(denied.headers.etag, undefined);
      assert.equal(denied.headers['cache-control'], 'no-store');
      assert.deepEqual(Object.keys(denied.body), ['error']);
    }
    assert.equal((await http(f.port, `${path}/missing/decision`, 'POST', {}, headers)).status, 403);
    assert.equal((await http(f.port, '/api/access/logout', 'POST', undefined, headers)).status, 200);
    for (const identity of [headers, f.remote()]) {
      assert.equal((await http(f.port, path, 'GET', undefined, { ...identity, 'if-none-match': '*' })).status, 401);
    }
  } finally { await f.close(); }
});
