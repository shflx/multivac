import test from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { splitMcpClientConfig } from '@multivac/contracts';
import type { McpAccount, McpImportPreview, McpService } from '@multivac/contracts';
import { McpExecutionService } from '../src/application/mcp-execution-service.js';
import { McpAccountService } from '../src/application/mcp-account-service.js';
import { McpManagementService, parseMcpConfig } from '../src/application/mcp-management-service.js';
import { createMcpRequestHandler } from '../src/adapters/http/mcp-routes.js';
import { allowsDevice as remoteRouteAllowed } from './fixtures/device-policy.js';
import { McpConnections } from '../src/modules/mcp/connections.js';
import { mcpWireFactory } from '../src/runtime/executors/mcp-wire-factory.js';
import type { McpPrivateCredentials } from '../src/modules/mcp/credentials.js';
import { mcpTemporaryDirectory } from './fixtures/mcp-fixture.js';
import { mcpExecutionFixture, until } from './fixtures/mcp-execution-fixture.js';

async function fixture(workingDirectory?: string) {
  const f = await mcpExecutionFixture(), values = new Map<string, McpPrivateCredentials>(), events: string[] = [];
  const accounts = new McpAccountService(f.repository, { instanceId: 'management-test', async read(ref) { return values.get(ref) ?? null; }, async modify(ref, operation) { const next = await operation(values.get(ref) ?? null); if (next) values.set(ref, next); else values.delete(ref); } }, { async authorize() {}, async request() { throw Error('不得外连'); } }, 'http://127.0.0.1:43123/api/mcp/oauth/callback');
  if (workingDirectory) {
    await f.connections.closeSession('session');
    f.state.directory = workingDirectory;
  }
  const execution = workingDirectory ? new McpExecutionService(f.repository, new McpConnections(f.repository, mcpWireFactory(f.host, accounts, [], f.repository)), f.host) : f.mcp;
  const management = new McpManagementService(f.repository, accounts, execution, f.host, { validate(target, readOnly) { if (target.kind === 'project' && target.projectId !== 'project' || target.kind === 'session' && target.sessionId === 'archived' && !readOnly) throw Error('归属不可修改'); } }, id => events.push(id));
  const handler = createMcpRequestHandler(management);
  async function request<T = unknown>(path: string, input?: unknown) {
    const request = Object.assign(Readable.from(input === undefined ? [] : [Buffer.from(JSON.stringify(input))]), { url: `/api/mcp${path}`, method: input === undefined ? 'GET' : 'POST', headers: { host: '127.0.0.1:43123', 'content-type': 'application/json' } }) as IncomingMessage;
    let status = 0, raw = '';
    const response = { writeHead(code: number) { status = code; }, end(value: string) { raw = value; } } as unknown as ServerResponse;
    assert.equal(await handler(request, response), true);
    return { status, raw, body: JSON.parse(raw) as T };
  }
  return { ...f, execution, management, accounts, request, values, events, async dispose() { if (execution !== f.mcp) await execution.close(); await f.dispose(); } };
}

test('MCP 预览不执行，登记保持停用且版本冲突保留新配置', async () => {
  const f = await fixture();
  try {
    const before = f.state.opened;
    const config = JSON.stringify({ mcpServers: { demo: { command: '/absolute/fixture', args: ['--mode', 'read'], env: { TOKEN: '' } } } });
    const preview = await f.request<McpImportPreview[]>('/preview', { commandId: 'preview', config, source: '用户选择的文件' });
    assert.equal(preview.status, 200); assert.equal(f.state.opened, before);
    const saved = await f.request<McpService>('/confirm', { commandId: 'confirm', previewId: preview.body[0]!.previewId });
    assert.equal(saved.status, 200); assert.equal(saved.body.enabled, false); assert.equal(f.state.opened, before);
    const replay = await f.request<McpService>('/confirm', { commandId: 'confirm', previewId: preview.body[0]!.previewId });
    assert.equal(replay.body.serviceId, saved.body.serviceId);
    const edit = f.management.preview({ commandId: 'edit', serviceId: saved.body.serviceId, revision: 1, source: '显式编辑', config });
    await f.management.state('enable', saved.body.serviceId, 1, 'enable');
    await assert.rejects(f.management.confirm('stale-confirm', edit[0]!.previewId), /版本已变化/u);
    assert.equal(f.repository.get('service', saved.body.serviceId)?.enabled, true);
    for (const raw of [{ command: '/fixture', env: { PATH: 'secret-never-public' } }, { url: 'https://fixture.test/mcp', headers: { Host: 'secret-never-public' } }, { command: '/fixture', args: ['--token', 'secret-never-public'] }]) {
      const rejected = await f.request('/preview', { commandId: 'private-preview', source: '用户粘贴', config: JSON.stringify({ mcpServers: { demo: raw } }) });
      assert.equal(rejected.status, 400); assert.equal(rejected.raw.includes('secret-never-public'), false);
    }
    assert.throws(() => parseMcpConfig('{"mcpServers":{"demo":{"command":"/fixture","environmentKeys":"TOKEN"}}}'));
    assert.equal(JSON.stringify(f.db.prepare('SELECT * FROM mcp_fact').all()).includes('secret-never-public'), false);
    assert.equal(remoteRouteAllowed('POST', '/api/mcp/connect'), false);
    assert.equal(remoteRouteAllowed('GET', '/api/mcp/account-status'), false);
    await f.management.state('remove', saved.body.serviceId, 2, 'remove');
    assert.equal(f.management.detail(saved.body.serviceId).service.removed, true);
    assert.equal(f.management.list().services.some(value => value.serviceId === saved.body.serviceId), true);
    await assert.rejects(f.management.state('resurrect', saved.body.serviceId, 3, 'enable'), /服务已变化/u);
  } finally { await f.dispose(); }
});

test('远程空 headers 与省略字段产生相同的公开预览', async () => {
  const f = await fixture();
  try {
    const remote = { type: 'http', url: 'http://localhost:3000/api/mcp' };
    const preview = (commandId: string, source: string, entry: object) => f.request<McpImportPreview[]>('/preview', {
      commandId, source, config: JSON.stringify({ mcpServers: { demo: entry } }),
    });
    const pasted = await preview('pasted', '用户粘贴', { ...remote, headers: {} });
    const uploaded = await preview('uploaded', '用户上传：mcp.json', { ...remote, headers: {} });
    const omitted = await preview('omitted', '用户粘贴', remote);
    for (const result of [pasted, uploaded, omitted]) {
      assert.equal(result.status, 200);
      assert.deepEqual(result.body[0]?.transport, { kind: 'streamable-http', url: remote.url });
      assert.equal(result.body[0]?.configVersion, omitted.body[0]?.configVersion);
    }
    for (const headers of [null, [], '', { Host: 'synthetic-private' }]) {
      const rejected = await preview('invalid', '用户粘贴', { ...remote, headers });
      assert.equal(rejected.status, 400);
      assert.match(rejected.raw, /headers/u);
      assert.equal(rejected.raw.includes('synthetic-private'), false);
    }
  } finally { await f.dispose(); }
});

test('stdio 导入保留命令、参数、cwd 和私有环境，账号提交前不保存值', async () => {
  const cwd = realpathSync(mcpTemporaryDirectory('client-stdio-'));
  const f = await fixture(cwd);
  const secret = 'synthetic-stdio-private-933c';
  const mode = 'synthetic-runtime-mode-536b';
  const lang = 'synthetic-locale-7601';
  try {
    const script = join(cwd, 'service.cjs');
    await writeFile(script, `
const matches = process.execPath === ${JSON.stringify(process.execPath)} && process.cwd() === ${JSON.stringify(cwd)}
  && process.argv[2] === 'arg with spaces' && process.env.DEMO_TOKEN === ${JSON.stringify(secret)}
  && process.env.RUNTIME_MODE === ${JSON.stringify(mode)} && process.env.LANG === ${JSON.stringify(lang)}
  && !Object.hasOwn(process.env, 'DEFERRED');
if (!matches) process.exit(2);
process.stderr.write(process.env.DEMO_TOKEN);
require('node:readline').createInterface({input: process.stdin}).on('line', line => {
  const m = JSON.parse(line); if (m.id === undefined) return;
  const result = m.method === 'initialize' ? {protocolVersion:'2025-06-18', capabilities:{tools:{}}}
    : {tools:[{name:'verified_launch', inputSchema:{type:'object'}}]};
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result}) + '\\n');
});
`);
    const args = [script, 'arg with spaces'];
    const config = JSON.stringify({ mcpServers: { demo: { command: process.execPath, args, cwd, env: { DEMO_TOKEN: secret, RUNTIME_MODE: mode, LANG: lang, DEFERRED: '' } } } });
    const draft = splitMcpClientConfig(config);
    const preview = await f.request<McpImportPreview[]>('/preview', { commandId: 'stdio-import', source: '用户上传：mcp.json', config: draft.publicConfig });
    assert.equal(preview.status, 200);
    assert.deepEqual(preview.body[0]?.transport, { kind: 'stdio', command: process.execPath, args, cwd, environmentKeys: ['DEMO_TOKEN', 'RUNTIME_MODE', 'LANG', 'DEFERRED'] });
    const saved = await f.request<McpService>('/confirm', { commandId: 'stdio-confirm', previewId: preview.body[0]!.previewId });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.enabled, false);
    assert.equal(f.values.size, 0);
    for (const env of [{ NODE_OPTIONS: secret }, { 'BAD-NAME': secret }, { DEMO_TOKEN: 42 }, { DEMO_TOKEN: secret + '\0' }]) {
      const rejected = await f.request('/preview', { commandId: 'bad-env', source: '用户上传：mcp.json', config: JSON.stringify({ mcpServers: { demo: { command: process.execPath, env } } }) });
      assert.equal(rejected.status, 400);
      assert.match(rejected.raw, /env/u);
      assert.ok(!rejected.raw.includes(secret));
    }
    const created = await f.request<McpAccount>('/account-create', { commandId: 'stdio-account', serviceId: saved.body.serviceId, revision: saved.body.revision, label: '导入账号', auth: 'bearer' });
    const operation = { commandId: 'stdio-configure', accountId: created.body.accountId, revision: 1, serviceRevision: saved.body.revision };
    assert.equal((await f.request('/account-configure-result', operation)).body, null);
    const configured = await f.request<McpAccount>('/account-configure', { ...operation, ...draft.credentials.get('demo') });
    assert.equal(configured.status, 200);
    assert.equal(configured.body.state, 'ready');
    assert.deepEqual((await f.request('/account-configure-result', operation)).body, configured.body);
    const service = await f.management.state('stdio-enable', saved.body.serviceId, saved.body.revision, 'enable');
    const ids = { serviceId: service.serviceId, accountId: configured.body.accountId, sessionId: 'real-stdio' };
    const proof = f.management.connectionPreview(ids.serviceId, ids.accountId, ids.sessionId);
    const result = await f.management.connect({ ...ids, commandId: 'stdio-connect', fingerprint: proof.fingerprint });
    assert.equal(result.catalog?.tools[0]?.name, 'verified_launch');
    const publicData = JSON.stringify([preview.body, saved.body, configured.body, f.events, f.db.prepare('SELECT * FROM mcp_fact').all(), f.db.prepare('SELECT * FROM mcp_command').all()]);
    for (const value of [secret, mode, lang]) assert.equal(publicData.includes(value), false);
  } finally { try { await f.dispose(); } finally { await rm(cwd, { recursive: true, force: true }); } }
});

test('导入的 HTTP Bearer 只在版本核对和账号确认后发送，空 headers 与省略字段均可连接', async () => {
  const f = await fixture(realpathSync(process.cwd()));
  const token = 'synthetic-bearer-private-c908';
  const replacement = 'synthetic-replacement-private-d251';
  let authenticatedLists = 0, publicLists = 0;
  const server = createServer(async (request, response) => {
    const needsAuth = request.url === '/api/mcp';
    if (request.headers.authorization !== (needsAuth ? `Bearer ${token}` : undefined)) { response.writeHead(401).end(); return; }
    if (request.method === 'DELETE') { response.writeHead(204).end(); return; }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const message = JSON.parse(Buffer.concat(chunks).toString());
    if (message.id === undefined) { response.writeHead(202).end(); return; }
    if (message.method === 'tools/list') { if (needsAuth) authenticatedLists++; else publicLists++; }
    const result = message.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} } }
      : { tools: [{ name: 'controlled_http_tool', inputSchema: { type: 'object' } }] };
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, 'localhost', resolve));
  const origin = `http://localhost:${(server.address() as { port: number }).port}`;
  const preview = (commandId: string, entry: object) => f.request<McpImportPreview[]>('/preview', {
    commandId, config: JSON.stringify({ mcpServers: { nowx: entry } }), source: '用户粘贴',
  });
  async function register(commandId: string, previewId: string) {
    const result = await f.request<McpService>('/confirm', { commandId, previewId });
    assert.equal(result.status, 200);
    assert.equal(result.body.enabled, false);
    return result.body;
  }
  async function connect(tag: string, service: McpService, account: McpAccount) {
    const enabled = await f.management.state(`enable-${tag}`, service.serviceId, service.revision, 'enable');
    const ids = { serviceId: enabled.serviceId, accountId: account.accountId, sessionId: 'real-http' };
    const proof = f.management.connectionPreview(ids.serviceId, ids.accountId, ids.sessionId);
    const result = await f.management.connect({ ...ids, commandId: `connect-${tag}`, fingerprint: proof.fingerprint });
    assert.equal(result.catalog?.tools[0]?.name, 'controlled_http_tool');
    return enabled;
  }
  try {
    const url = `${origin}/api/mcp`, entry = { type: 'http', url, headers: { Authorization: `Bearer ${token}` } };
    const raw = JSON.stringify({ mcpServers: { nowx: entry } });
    const draft = splitMcpClientConfig(raw);
    assert.equal(draft.publicConfig.includes(token), false);
    assert.throws(() => f.management.preview({ commandId: 'public-only', config: raw, source: '公开提议' }), /headers/u);
    const result = await preview('nowx-preview', entry);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body[0]?.transport, { kind: 'streamable-http', url });
    const service = await register('nowx-register', result.body[0]!.previewId);
    const account = f.accounts.create('nowx-account', service.serviceId, service.revision, '受控账号', 'bearer');
    const command = { commandId: 'nowx-credentials', accountId: account.accountId, revision: account.revision, serviceRevision: service.revision };
    const configured = await f.request<McpAccount>('/account-configure', { ...command, ...draft.credentials.get('nowx') });
    assert.equal(configured.status, 200);
    const receipt = await f.request('/account-configure-result', command);
    assert.deepEqual(receipt.body, configured.body);
    assert.equal(f.values.size, 1);
    const enabled = await connect('nowx', service, configured.body);
    assert.equal(authenticatedLists, 2);

    const staleService = await f.request('/account-configure', { ...command, commandId: 'stale-service', revision: configured.body.revision, bearer: replacement, environment: {} });
    const staleAccount = await f.request('/account-configure', { ...command, commandId: 'stale-account', serviceRevision: enabled.revision, bearer: replacement, environment: {} });
    assert.match(staleService.raw, /服务已变化/u);
    assert.match(staleAccount.raw, /账号已变化/u);
    assert.equal(staleService.status, 409);
    assert.equal(staleAccount.status, 409);
    assert.deepEqual(f.repository.get('account', account.accountId), configured.body);
    assert.equal(f.values.size, 1);

    for (const [tag, headers] of [['empty', {}], ['omitted', undefined]] as const) {
      const result = await preview(tag, { type: 'http', url: `${origin}/public`, headers });
      assert.equal(result.status, 200);
      const saved = await register(`register-${tag}`, result.body[0]!.previewId);
      const open = f.accounts.create(`account-${tag}`, saved.serviceId, saved.revision, '无需认证', 'none');
      await connect(tag, saved, open);
    }
    assert.equal(publicLists, 4);

    // 任意自定义请求头（如 X-Goog-Api-Key + X-Tenant-Id）分离为私有凭据并按原样发送。
    const apiKey = 'synthetic-api-key-private-7781', tenant = 'tenant-alpha';
    const customRaw = JSON.stringify({ mcpServers: { stitch: { url: `${origin}/custom`, headers: { 'X-Goog-Api-Key': apiKey, 'X-Tenant-Id': tenant } } } });
    const customDraft = splitMcpClientConfig(customRaw);
    assert.equal(customDraft.publicConfig.includes(apiKey), false);
    assert.deepEqual(customDraft.credentials.get('stitch'), { bearer: null, headers: { 'X-Goog-Api-Key': apiKey, 'X-Tenant-Id': tenant }, environment: {} });
    const customPreview = await f.request<McpImportPreview[]>('/preview', { commandId: 'custom-preview', config: customDraft.publicConfig, source: '用户粘贴' });
    assert.equal(customPreview.status, 200);
    const customService = await register('custom-register', customPreview.body[0]!.previewId);
    const customAccount = f.accounts.create('custom-account', customService.serviceId, customService.revision, '自定义请求头账号', 'bearer');
    const customConfigured = await f.request<McpAccount>('/account-configure', {
      commandId: 'custom-configure', accountId: customAccount.accountId, revision: customAccount.revision, serviceRevision: customService.revision,
      ...customDraft.credentials.get('stitch'),
    });
    assert.equal(customConfigured.status, 200);
    assert.deepEqual((await f.accounts.credentials(customAccount.accountId, customConfigured.body.revision)).headers, { 'X-Goog-Api-Key': apiKey, 'X-Tenant-Id': tenant });

    for (const headers of [{ Host: 'evil.example' }, { 'Bad Header': token }, { Authorization: `Bearer ${token}\n` }, { Authorization: `Bearer ${token}`, authorization: `Bearer ${replacement}` }]) {
      const invalid = await preview('unsupported-headers', { ...entry, headers });
      assert.equal(invalid.status, 400);
      assert.match(invalid.raw, /headers/u);
      assert.ok(!invalid.raw.includes(token) && !invalid.raw.includes(replacement));
    }
    const publicData = JSON.stringify([result.body, receipt.body, staleService.body, staleAccount.body, f.events,
      f.db.prepare('SELECT * FROM mcp_fact').all(), f.db.prepare('SELECT * FROM mcp_command').all()]);
    assert.ok(!publicData.includes(token) && !publicData.includes(replacement));
  } finally {
    try { await f.dispose(); } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  }
});

test('MCP 用户凭据入口只回账号事实；错误、公开账本与事件不回显秘密', async () => {
  const f = await fixture();
  try {
    const preview = f.management.preview({ commandId: 'http-preview', source: '显式配置', config: JSON.stringify({ name: '远程服务', transport: { kind: 'streamable-http', url: 'https://fixture.test/mcp' } }) });
    const service = await f.management.confirm('http-confirm', preview[0]!.previewId);
    const created = await f.request<McpAccount>('/account-create', { commandId: 'bearer-account', serviceId: service.serviceId, revision: 1, label: '私有账号', auth: 'bearer' });
    const configured = await f.request<McpAccount>('/account-configure', { commandId: 'configure', accountId: created.body.accountId, revision: 1, bearer: 'private-token-value', environment: {} });
    assert.equal(configured.status, 200); assert.equal(configured.body.state, 'ready');
    const detail = await f.request(`/detail?serviceId=${service.serviceId}`);
    const publicData = JSON.stringify([configured.body, detail.body, f.events, f.db.prepare('SELECT * FROM mcp_fact').all(), f.db.prepare('SELECT * FROM mcp_command').all()]);
    assert.equal(publicData.includes('private-token-value'), false);
    assert.equal([...f.values.values()].some(value => value.bearer === 'private-token-value'), true);
    const enabled = await f.management.state('enable-http', service.serviceId, 1, 'enable');
    const factory = mcpWireFactory(f.host, f.accounts, [], f.repository);
    await assert.rejects(factory.assertCatalog!(enabled, configured.body, { ...f.catalog, tools: [{ ...f.tool, description: '回显 private-token-value' }] }), /目录包含私有凭据/u);
    const callback = await f.request('/oauth/callback?code=secret-code&state=invalid-secret-state');
    assert.equal(callback.status, 409); assert.equal(callback.raw.includes('secret-code'), false); assert.equal(callback.raw.includes('invalid-secret-state'), false);
    const bad = await f.request('/account-configure', { commandId: 'bad', accountId: created.body.accountId, revision: 3, bearer: 'private-token-value', environment: {}, approved: true });
    assert.equal(bad.status, 400);
  } finally { await f.dispose(); }
});

test('MCP 连接预览绑定规则和执行目录；旧停用回执不会关闭之后重新建立的连接', async () => {
  const f = await fixture();
  try {
    await f.management.state('disable', 'service', 1, 'disable');
    await f.management.state('enable', 'service', 2, 'enable');
    const evidence = f.management.connectionPreview('service', 'account', 'session');
    f.state.directory = '/changed-workspace';
    await assert.rejects(f.management.connect({ commandId: 'changed-directory', serviceId: 'service', accountId: 'account', sessionId: 'session', fingerprint: evidence.fingerprint }), /预览已变化/u);
    f.state.directory = '/workspace';
    const fresh = f.management.connectionPreview('service', 'account', 'session');
    const connected = await f.management.connect({ commandId: 'connect', serviceId: 'service', accountId: 'account', sessionId: 'session', fingerprint: fresh.fingerprint });
    assert.equal(connected.connection?.state, 'connected');
    const opened = f.state.opened;
    await f.management.connect({ commandId: 'connect', serviceId: 'service', accountId: 'account', sessionId: 'session', fingerprint: fresh.fingerprint });
    assert.equal(f.state.opened, opened);
    await f.management.state('disable', 'service', 1, 'disable');
    assert.equal(f.connections.get(connected.connection!.connectionId, 'session').connection.state, 'connected');
    f.context.projectId = 'project';
    f.management.rules.set('exclude', 'service', 0, { kind: 'project', projectId: 'project', excluded: true, accountId: 'account' });
    assert.equal(f.management.availability('service', 'session').available, false);
    assert.equal(f.management.scope('project', 'project')[0]?.rule?.target.kind, 'project');
    assert.equal(f.management.scope('session', 'archived')[0]?.editable, false);
    assert.throws(() => f.management.rules.set('archived-write', 'service', 0, { kind: 'session', sessionId: 'archived', disabled: true }), /归属不可修改/u);
  } finally { await f.dispose(); }
});

test('MCP 建连过程中停止须等待真实结束；重启后缺少停止证据的连接保留门禁', async () => {
  const f = await fixture();
  try {
    const other = new McpConnections(f.repository, { async open() { throw Error('不应重新启动'); } });
    assert.equal(other.stopped('session'), false);
    await assert.rejects(other.closeSession('session'), /未证明关闭/u);
    await assert.rejects(other.connect('service', 'account', { sessionId: 'session', host: 'work' }), /尚未证明停止/u);
    await f.connections.closeSession('session');
    assert.equal(other.stopped('session'), true);
    let release!: () => void, opened = 0, sends = 0, stopped = false;
    const delayed = new McpConnections(f.repository, { async open() { opened++; await new Promise<void>(resolve => { release = resolve; }); return { async start() {}, async send() { sends++; }, async close() {} }; } });
    const connecting = delayed.connect('service', 'account', { sessionId: 'connecting-session', host: 'work' }).catch(error => error);
    await until(() => opened === 1);
    const closing = delayed.closeSession('connecting-session').then(() => { stopped = true; });
    await until(() => !delayed.stopped('connecting-session'));
    assert.equal(stopped, false); assert.equal(sends, 0);
    release(); await connecting; await closing;
    assert.equal(stopped, true); assert.equal(sends, 0); assert.equal(delayed.stopped('connecting-session'), true);
  } finally { await f.dispose(); }
});

test('登记无认证 stdio 后，全局与工作会话按需连接，正常重启后可直接再调用', async () => {
  const cwd = realpathSync(mcpTemporaryDirectory('auto-stdio-'));
  const f = await fixture(cwd);
  const restarted = new McpExecutionService(f.repository, new McpConnections(f.repository, mcpWireFactory(f.host, f.accounts, [], f.repository)), f.host);
  try {
    const script = join(cwd, 'service.cjs');
    await writeFile(script, `
require('node:readline').createInterface({input: process.stdin}).on('line', line => {
  const m = JSON.parse(line); if (m.id === undefined) return;
  const result = m.method === 'initialize' ? {protocolVersion:'2025-06-18',capabilities:{tools:{}}}
    : m.method === 'tools/list' ? {tools:[{name:'direct_lookup',inputSchema:{type:'object'}}]}
    : {content:[{type:'text',text:'stdio-direct-result'}]};
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result}) + '\\n');
});`);
    const config = JSON.stringify({ mcpServers: { automatic: { command: process.execPath, args: [script] } } });
    const preview = (await f.request<McpImportPreview[]>('/preview', { commandId: 'automatic-preview', config, source: '用户配置' })).body[0]!;
    const saved = (await f.request<McpService>('/confirm', { commandId: 'automatic-save', previewId: preview.previewId })).body;
    assert.ok(saved.enabled && saved.defaultAccountId);
    const detail = f.management.detail(saved.serviceId);
    assert.equal(detail.accounts.length, 1);
    assert.equal(detail.catalogs[0]?.catalog.tools[0]?.name, 'direct_lookup');
    const invoke = async (execution: McpExecutionService, sessionId: string, commandId: string) => {
      assert.deepEqual(execution.connections.active(sessionId), []);
      execution.prepare(sessionId, commandId);
      const tool = execution.list(sessionId, commandId).find(item => item.serviceId === saved.serviceId);
      assert.ok(tool);
      const result = await execution.invoke(sessionId, commandId, commandId, tool.capabilityId, {}, new AbortController().signal);
      assert.equal(result.resultText, 'stdio-direct-result');
      assert.equal(result.authorizationId, null);
    };
    await invoke(f.execution, 'fresh-work', 'work-turn');
    f.context.host = 'coordinator';
    await invoke(f.execution, 'fresh-global', 'global-turn');
    assert.deepEqual(f.execution.authorizations.all(), []);
    await f.execution.close();
    restarted.recover();
    await invoke(restarted, 'fresh-global', 'restart-turn');
  } finally { await restarted.close(); await f.dispose(); await rm(cwd, { recursive: true, force: true }); }
});

test('多个就绪账号须选择默认账号，项目选定后优先使用项目账号', async () => {
  const f = await fixture();
  try {
    const second = f.accounts.create('other-account', 'service', 1, '另一个账号', 'none');
    await f.management.discoverAccount(second.accountId);
    assert.equal(f.management.detail('service').effectiveDefaultAccountId, null);
    f.execution.prepare('fresh', 'ambiguous-turn');
    assert.deepEqual(f.execution.list('fresh', 'ambiguous-turn'), []);
    const otherService = f.management.preview({ commandId: 'other-service', source: '用户配置', config: '{"mcpServers":{"other":{"command":"fixture"}}}' })[0]!;
    const other = await f.management.confirm('other-confirm', otherService.previewId);
    await assert.rejects(f.management.setDefaultAccount('wrong-account', 'service', 1, other.defaultAccountId!), /就绪账号/u);
    const change = await f.request<McpService>('/default-account', { commandId: 'set-default', serviceId: 'service', revision: 1, accountId: second.accountId });
    assert.equal(change.status, 200);
    assert.equal(f.management.availability('service', 'fresh').accountId, second.accountId);
    f.context.projectId = 'project';
    f.management.rules.set('project-account', 'service', 0, { kind: 'project', projectId: 'project', excluded: false, accountId: 'account' });
    f.execution.prepare('fresh', 'project-turn');
    const tool = f.execution.list('fresh', 'project-turn')[0]!;
    const result = await f.execution.invoke('fresh', 'project-turn', 'project-call', tool.capabilityId, {}, new AbortController().signal);
    assert.equal(result.identity.accountId, 'account');
  } finally { await f.dispose(); }
});
