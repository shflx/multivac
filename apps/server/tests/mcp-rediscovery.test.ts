import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { McpHttpWire } from '../src/modules/mcp/client.js';
import { McpConnections } from '../src/modules/mcp/connections.js';
import { McpExecutionService } from '../src/application/mcp-execution-service.js';
import { McpRuleService } from '../src/modules/mcp/rules.js';
import { mcpFingerprint } from '../src/modules/mcp/mcp.js';
import { mcpExecutionFixture, until } from './fixtures/mcp-execution-fixture.js';

const others = Array.from({ length: 256 }, (_, i) => ({ name: `other_${i}`, inputSchema: { type: 'object' } }));
const stale = { errorCode: 'catalog-changed', stage: 'catalog', requestState: 'not-sent' };
async function fixture(t: TestContext, policy: 'ask' | 'allow' = 'allow') {
  const f = await mcpExecutionFixture();
  t.after(() => f.dispose());
  f.policy(policy);
  const refresh = () => f.connections.refresh(f.live.connection.connectionId, 'session');
  f.mcp.prepare('session', 'command');
  const id = f.mcp.list('session', 'command')[0]!.capabilityId;
  const invoke = (command = 'command') => f.mcp.invoke('session', command, 'call', id, {}, new AbortController().signal);
  const count = () => f.sent.filter(m => m.method === 'tools/call').length;
  return { ...f, refresh, invoke, count, wire: f.wireControl };
}

test('回环 HTTP：257 项换序、换页、缩至两项仍可调用原工具，移除目标后拒绝', async t => {
  const f = await mcpExecutionFixture();
  f.policy('allow');
  await f.connections.close(f.live.connection.connectionId);
  let tools = [f.tool, ...others], size = 100, calls = 0, session = 'one';
  const server = createServer(async (req, res) => {
    if (req.method === 'DELETE') return res.writeHead(204).end();
    let body = '';
    for await (const chunk of req) body += chunk;
    const { id, method, params } = JSON.parse(body);
    if (!id) return res.writeHead(202).end();
    const offset = Number(params.cursor ?? 0), end = offset + size;
    if (method === 'tools/call') calls++;
    const result = method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} } }
      : method === 'tools/list' ? { tools: tools.slice(offset, end), nextCursor: end < tools.length ? String(end) : undefined }
      : { content: [{ type: 'text', text: 'ok' }] };
    res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': session }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  let mcp: McpExecutionService;
  t.after(async () => {
    try { await mcp?.close(); }
    finally { server.close(); server.closeAllConnections(); await f.dispose(); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const addr = server.address(); assert.ok(addr && typeof addr !== 'string');
  const url = `http://127.0.0.1:${addr.port}`;
  const connections = new McpConnections(f.repository, { async open() { return new McpHttpWire(url, { async authorize() {}, async credentials() { return {}; } }); } });
  mcp = new McpExecutionService(f.repository, connections, f.host);
  const { connection, catalog } = await connections.connect('service', 'account', { sessionId: 'http', host: 'work' });
  assert.equal(catalog.tools.length, 257);
  mcp.prepare('http', 'turn');
  const id = mcp.list('http', 'turn').find(item => item.name === 'lookup')!.capabilityId;
  const invoke = (call: string) => mcp.invoke('http', 'turn', call, id, {}, new AbortController().signal);
  tools.reverse(); size = 62;
  assert.equal((await connections.refresh(connection.connectionId, 'http')).version, catalog.version);
  tools = [others[0]!, f.tool];
  assert.equal((await invoke('ok')).state, 'succeeded');
  tools = others.slice(0, 2);
  await assert.rejects(invoke('missing'), stale);
  session = 'two';
  await assert.rejects(invoke('header'), { errorCode: 'identity-changed', requestState: 'not-sent' });
  assert.equal(calls, 1);
});

for (const change of ['description', 'inputSchema', 'annotations'] as const) test(`目标 ${change} 变化不发送`, async t => {
  const f = await fixture(t);
  f.wire.tools = [{ ...f.tool, [change]: change === 'description' ? 'changed' : {} }];
  await assert.rejects(f.invoke(), stale); assert.equal(f.count(), 0);
});

test('重复工具折叠，定义数组不同的同名工具拒绝', async t => {
  const f = await fixture(t);
  f.wire.tools = [f.tool, f.tool]; assert.equal((await f.refresh()).version, f.live.catalog.version);
  f.wire.tools = [['a', 'b'], ['b', 'a']].map(required => ({ ...f.tool, inputSchema: { type: 'object', required } }));
  await assert.rejects(f.refresh(), { code: 'unsupported-protocol' });
});

for (const when of ['before', 'during', 'gate', 'continuous']) test(`目录通知 ${when}`, async t => {
  const f = await fixture(t);
  if (when === 'before') f.wire.notify!();
  if (when === 'during' || when === 'continuous') f.wire.onList = async () => { f.wire.notify!(); if (when === 'during') delete f.wire.onList; };
  if (when === 'gate') f.wire.beforeCall = f.wire.notify;
  if (when === 'gate' || when === 'continuous') {
    await assert.rejects(f.invoke(), stale); assert.equal(f.count(), 0);
  } else { assert.equal((await f.invoke()).state, 'succeeded'); assert.equal(f.count(), 1); }
});

for (const target of [true, false]) test(`等待许可时${target ? '目标' : '无关'}工具变化`, async t => {
  const f = await fixture(t, 'ask');
  const pending = f.invoke(); await until(() => !!f.mcp.authorizations.all().length);
  const request = f.mcp.authorizations.all()[0]!;
  f.wire.tools = [others[0], ...(target ? [] : [f.tool])]; f.wire.notify!();
  await f.mcp.authorizations.decide(request.requestId, 1, 'once', 'decision');
  if (target) await assert.rejects(pending, stale); else assert.equal((await pending).state, 'succeeded');
  assert.equal(f.count(), target ? 0 : 1);
});

test('并发刷新不得回滚目录', async t => {
  const f = await fixture(t), hold = Promise.withResolvers<void>();
  f.wire.onList = () => hold.promise;
  const early = f.refresh(); delete f.wire.onList;
  f.wire.tools = [others[0]];
  const latest = await f.refresh(); hold.resolve(); await Promise.allSettled([early]);
  assert.equal(f.connections.get(f.live.connection.connectionId, 'session').catalog.catalogId, latest.catalogId);
});

for (const mode of ['disconnect', 'replaced', 'unknown', 'mid-list']) test(`发送前连接 ${mode}`, async t => {
  const f = await fixture(t);
  if (mode === 'mid-list') f.wire.onList = async () => { delete f.wire.onList; f.wire.disconnect!(); };
  else f.wire.disconnect!();
  if (mode === 'replaced') {
    await f.connections.close(f.live.connection.connectionId);
    await f.connections.connect('service', 'account', { sessionId: 'session', host: 'work' });
  }
  if (mode === 'unknown') {
    f.wire.failClose = true;
    try { await assert.rejects(f.invoke(), { errorCode: 'result-unknown', requestState: 'not-sent' }); }
    finally { f.wire.failClose = false; }
    assert.equal(f.count(), 0); assert.equal(f.state.opened, 1);
  } else { assert.equal((await f.invoke()).state, 'succeeded'); assert.equal(f.count(), 1); assert.equal(f.state.opened, 2); }
});

for (const change of ['service', 'account', 'rule', 'turn', 'policy']) test(`身份或许可变化 ${change}`, async t => {
  const f = await fixture(t);
  if (change === 'service' || change === 'account') f.repository.commit(change, mcpFingerprint(change), new Date().toISOString(), tx => tx.put(change, { ...f[change], revision: 2 }, 1));
  if (change === 'rule') new McpRuleService(f.repository, { validate() {} }).set('rule', 'service', 0, { kind: 'session', sessionId: 'session', disabled: false });
  if (change === 'policy') f.wire.beforeCall = () => f.policy('ask');
  await assert.rejects(f.invoke(change === 'turn' ? 'different' : 'command'), { errorCode: change === 'policy' ? 'authorization-invalid' : 'identity-changed', requestState: 'not-sent' });
  assert.equal(f.count(), 0);
});

for (const change of ['disconnect', 'target', 'other']) test(`请求发送后 ${change} 不重发`, async t => {
  const f = await fixture(t);
  if (change === 'disconnect') {
    f.state.hang = true;
    const pending = f.invoke(); await until(() => f.count() === 1);
    f.wire.disconnect!();
    await assert.rejects(pending, { stage: 'response', requestState: 'result-unknown' });
  } else {
    f.wire.afterCall = () => { f.wire.tools = change === 'target' ? [] : [f.tool, others[0]]; f.wire.notify!(); };
    if (change === 'target') await assert.rejects(f.invoke(), { ...stale, requestState: 'result-recorded' });
    else assert.equal((await f.invoke()).state, 'succeeded');
  }
  assert.equal(f.count(), 1); assert.equal(f.state.opened, 1);
});

test('初次发现收到通知时只重读目录，不重复握手', async t => {
  const f = await fixture(t);
  await f.connections.close(f.live.connection.connectionId);
  f.wire.onList = async () => { delete f.wire.onList; f.wire.notify!(); };
  const next = await f.connections.connect('service', 'account', { sessionId: 'session', host: 'work' });
  assert.equal(next.catalog.version, f.live.catalog.version);
  assert.equal(f.sent.filter(item => item.method === 'initialize').length, 2);
});

test('等待许可时断线只允许恢复一次，再次断线不发送', async t => {
  const f = await fixture(t, 'ask');
  const pending = f.invoke(); await until(() => !!f.mcp.authorizations.all().length);
  f.wire.disconnect!();
  const request = f.mcp.authorizations.all()[0]!;
  f.wire.onList = async () => { if (f.state.opened === 2) f.wire.disconnect!(); };
  await f.mcp.authorizations.decide(request.requestId, 1, 'once', 'decision');
  await assert.rejects(pending, { requestState: 'not-sent' });
  assert.equal(f.count(), 0); assert.equal(f.state.opened, 2);
});

test('准备脱敏期间目录失效，发送前核对无关变化', async t => {
  const f = await fixture(t);
  f.host.redactor = async () => { f.wire.tools = [others[0], f.tool]; f.wire.notify!(); return text => text; };
  assert.equal((await f.invoke()).state, 'succeeded'); assert.equal(f.count(), 1);
});

async function accountFixture(t: TestContext, projectSelectsB: boolean) {
  const f = await mcpExecutionFixture();
  t.after(() => f.dispose());
  f.policy('allow');
  const account = { ...f.account, accountId: 'account-b' };
  f.repository.commit('add-b', mcpFingerprint(account), new Date().toISOString(), tx => tx.put('account', account, 0));
  if (projectSelectsB) {
    const discovered = await f.connections.connect('service', account.accountId, { sessionId: 'discovery', host: 'work' });
    await f.connections.close(discovered.connection.connectionId);
    f.context.projectId = 'project';
    new McpRuleService(f.repository, { validate() {} }).set('select-b', 'service', 0,
      { kind: 'project', projectId: 'project', excluded: false, accountId: account.accountId });
  }
  const sentBy: string[] = [];
  f.wireControl.afterCall = id => sentBy.push(id);
  f.mcp.prepare('session', 'command');
  const id = f.mcp.list('session', 'command')[0]!.capabilityId;
  const invoke = () => f.mcp.invoke('session', 'command', 'call', id, {}, new AbortController().signal);
  return { ...f, sentBy, invoke };
}

test('项目选择账号 B 时首次调用关闭账号 A 并仅通过 B 发送一次', async t => {
  const f = await accountFixture(t, true);
  assert.equal((await f.invoke()).state, 'succeeded');
  const old = f.repository.get('connection', f.live.connection.connectionId);
  assert.equal(old?.state, 'closed');
  assert.ok(old?.localStopConfirmedAt);
  assert.deepEqual(f.sentBy, ['account-b']);
});

test('项目选择账号 B 但无法确认 A 关闭时不建连也不发送', async t => {
  const f = await accountFixture(t, true), opened = f.state.opened;
  f.wireControl.failClose = true;
  try { await assert.rejects(f.invoke(), { stage: 'connection', requestState: 'not-sent' }); }
  finally { f.wireControl.failClose = false; }
  assert.equal(f.repository.get('connection', f.live.connection.connectionId)?.state, 'closing');
  assert.equal(f.state.opened, opened);
  assert.deepEqual(f.sentBy, []);
});

test('无项目选择时本轮固定账号 A，改连 B 后拒绝调用并保留 B 的连接', async t => {
  const f = await accountFixture(t, false);
  await f.connections.close(f.live.connection.connectionId);
  const next = await f.connections.connect('service', 'account-b', { sessionId: 'session', host: 'work' });
  await assert.rejects(f.invoke(), { errorCode: 'rule-denied', requestState: 'not-sent' });
  assert.deepEqual(f.connections.active('session'), [next.connection]);
  assert.deepEqual(f.sentBy, []);
});

async function pausedDiscovery(t: TestContext, mode: '首次建连' | '重连' | '刷新' = '重连') {
  const f = await mcpExecutionFixture(), entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  t.after(() => { resume.resolve(); return f.dispose(); });
  f.policy('allow');
  if (mode === '首次建连') await f.connections.close(f.live.connection.connectionId);
  f.mcp.prepare('session', 'command');
  const id = f.mcp.list('session', 'command')[0]!.capabilityId;
  if (mode === '重连') f.wireControl.disconnect!();
  f.wireControl.checkCatalog = () => { entered.resolve(); return resume.promise; };
  const call = (key: string, controller = new AbortController()) => f.mcp.invoke('session', 'command', key, id, {}, controller.signal);
  const count = () => f.sent.filter(m => m.method === 'tools/call').length;
  return { ...f, call, count, entered: entered.promise, resume: resume.resolve, catalogs: f.repository.list('catalog').length };
}

async function beforeResume(result: Promise<unknown>, f: Awaited<ReturnType<typeof pausedDiscovery>>) {
  try {
    const immediate = await Promise.race([result.then(() => true), new Promise<boolean>(resolve => setImmediate(resolve, false))]);
    assert.ok(immediate, '取消不应等待目录核对返回');
    assert.equal(f.count(), 0);
  } finally { f.resume(); }
}

const cancelled = { errorCode: 'cancelled', requestState: 'not-sent' };
for (const index of [0, 1]) test(`共享重连：第 ${index + 1} 个调用取消立即返回，其余调用各发送一次`, async t => {
  const f = await pausedDiscovery(t), controller = new AbortController();
  const calls = ['first', 'second', 'third'].map((key, i) => f.call(key, i === index ? controller : undefined));
  const results = Promise.allSettled(calls);
  await f.entered;
  controller.abort();
  await beforeResume(assert.rejects(calls[index]!, cancelled), f);
  for (const [i, result] of (await results).entries()) {
    if (i !== index) assert.ok(result.status === 'fulfilled' && result.value.state === 'succeeded');
  }
  assert.equal(f.state.opened, 2);
  assert.equal(f.count(), 2);
});

for (const retry of [false, true]) test(`共享重连：全部取消后${retry ? '立即新调用等待清理再建连' : '无活跃连接且未发送'}`, async t => {
  const f = await pausedDiscovery(t), a = new AbortController(), b = new AbortController();
  const calls = [assert.rejects(f.call('a', a), cancelled), assert.rejects(f.call('b', b), cancelled)];
  await f.entered;
  a.abort(); b.abort();
  const next = retry ? f.call('next') : null;
  await beforeResume(Promise.all(calls), f);
  if (next) {
    assert.equal((await next).state, 'succeeded');
    assert.equal(f.state.opened, 3);
    assert.equal(f.count(), 1);
  } else {
    await until(() => f.mcp.stopped('session'));
    assert.equal(f.count(), 0);
  }
});

for (const mode of ['首次建连', '重连', '刷新'] as const) test(`${mode}目录核对期间取消不发布目录或新连接`, async t => {
  const f = await pausedDiscovery(t, mode), controller = new AbortController();
  const rejected = mode === '刷新'
    ? assert.rejects(f.connections.refresh(f.live.connection.connectionId, 'session', controller.signal), { code: 'cancelled' })
    : assert.rejects(f.call('check', controller), cancelled);
  await f.entered;
  controller.abort(); f.resume();
  await rejected;
  if (mode !== '刷新') await until(() => f.mcp.stopped('session'));
  assert.equal(f.connections.active('session').length, mode === '刷新' ? 1 : 0);
  assert.equal(f.repository.list('catalog').length, f.catalogs);
  assert.equal(f.count(), 0);
});
