// npm run build 后验证实际契约、设备服务与路由；不派生子进程、不监听网络。
import assert from 'node:assert/strict';
import { attachMobile } from '../apps/web/tests/device-access-fixture.mjs';
import { mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const output = join(root, '.local/reports/mobile-app-redesign');
const results = [];
import { RemoteAccess, remoteConfigFromEnvironment, REMOTE_COOKIE } from '../apps/server/dist/adapters/http/remote-access.js';
import { deviceRouteAllowed, remoteBodyAllowed } from '../apps/server/dist/adapters/http/remote-policy.js';
import { createWebAssetsHandler } from '../apps/server/dist/adapters/http/web-assets.js';
import { streamPublicEvents, createSseConnection } from '../apps/server/dist/adapters/http/sse-connection.js';
import { createEventStreamRequestHandler } from '../apps/server/dist/adapters/http/event-stream-routes.js';

const scope = { current: () => true, session: id => id === 'global-coordinator' ? { kind: 'global' } : id === 'work' ? { kind: 'work' } : null };
const remoteRouteAllowed = (method, path) => deviceRouteAllowed(method, new URL(path, config.origin), scope);
const fixtures = new Map();
async function login(auth) {
  if (!fixtures.has(auth)) fixtures.set(auth, attachMobile(auth, config.origin));
  const session = await fixtures.get(auth).pair();
  const ticket = await session();
  return { cookie: ticket.cookie.split(';')[0], ticket, session };
}

const token = 'test-only-token-with-at-least-32-bytes';
const config = { enabled: true, token, origin: 'https://multivac.example', host: '0.0.0.0' };
function request({ method = 'GET', path = '/api/access', host = 'multivac.example', origin, cookie, address = '192.0.2.10', body } = {}) {
  const req = Readable.from(body === undefined ? [] : [typeof body === 'string' ? body : JSON.stringify(body)]);
  req.method = method; req.url = path; req.headers = { host };
  if (origin !== undefined) req.headers.origin = origin;
  if (cookie !== undefined) req.headers.cookie = cookie;
  if (body !== undefined) req.headers['content-type'] = 'application/json';
  req.socket = { remoteAddress: address, localPort: 4317 };
  return req;
}
class Response extends EventEmitter {
  headers = {}; status = 0; chunks = []; destroyed = false; writableEnded = false; headersSent = false;
  setHeader(name, value) { this.headers[name] = value; }
  writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers); this.headersSent = true; return this; }
  flushHeaders() {}
  write(data) { this.chunks.push(String(data)); return true; }
  end(data) { if (data !== undefined && data !== null) this.chunks.push(String(data)); this.writableEnded = true; }
  destroy() { if (this.destroyed) return; this.destroyed = true; this.emit('close'); }
}
async function test(name, fn) {
  try { await fn(); results.push({ name, passed: true }); console.log(`PASS ${name}`); }
  catch (error) { results.push({ name, passed: false, error: String(error) }); console.log(`FAIL ${name}: ${String(error)}`); }
  finally { for (const fixture of fixtures.values()) fixture.close(); fixtures.clear(); }
}
async function legacy(auth, overrides = {}) {
  const req = request({ method: 'POST', path: '/api/access/login', origin: config.origin, body: { token }, ...overrides });
  const res = new Response(); const identity = auth.identify(req); assert.ok(identity);
  await auth.handle(req, res, identity);
  return { res, cookie: res.headers['set-cookie']?.split(';')[0] };
}

await test('最长有效 token 经过 JSON 转义也不能登录', async () => {
  for (const value of ['"'.repeat(4096), '\u0001'.repeat(4096)]) {
    const auth = new RemoteAccess({ ...config, token: value });
    try { assert.equal((await legacy(auth, { body: { token: value } })).res.status, 404); }
    finally { auth.close(); }
  }
});

await test('删除登录路由不读取正文，关闭后拒绝外部请求', async () => {
  const auth = new RemoteAccess(config);
  const req = request({ method: 'POST', path: '/api/access/login', origin: config.origin, body: { token } });
  const identity = auth.identify(req); assert.ok(identity);
  const res = new Response(); const pending = auth.handle(req, res, identity);
  auth.close(); await pending;
  assert.equal(res.status, 404); assert.equal(req.readableDidRead, false); assert.equal(res.headers['set-cookie'], undefined);
  assert.equal(auth.identify(request()), null);
});

await test('外部访问默认关闭且本机配置仍可用', () => {
  const auth = new RemoteAccess(remoteConfigFromEnvironment({}));
  assert.equal(auth.identify(request()), null);
  assert.equal(auth.identify(request({ host: '127.0.0.1:4317', address: '127.0.0.1' })).kind, 'local'); auth.close();
});
await test('启用无效 token、origin、flag 时拒绝配置', () => {
  for (const environment of [{ MULTIVAC_REMOTE_ENABLED: '1' }, { MULTIVAC_REMOTE_ENABLED: 'yes' },
    { MULTIVAC_REMOTE_ENABLED: '1', MULTIVAC_REMOTE_TOKEN: token, MULTIVAC_REMOTE_ORIGIN: 'https://multivac.example/' },
    { MULTIVAC_REMOTE_ENABLED: '1', MULTIVAC_REMOTE_TOKEN: token, MULTIVAC_REMOTE_ORIGIN: 'https://u:p@multivac.example' }]) assert.throws(() => remoteConfigFromEnvironment(environment));
});
await test('Host/Origin 必须精确同源，伪造 localhost 与转发头不能提升权限', () => {
  const auth = new RemoteAccess(config);
  assert.equal(auth.identify(request({ host: 'localhost:4317' })), null);
  assert.equal(auth.identify(request({ origin: 'https://evil.example' })), null);
  assert.equal(auth.identify(request({ method: 'POST' })), null);
  const req = request(); req.headers['x-forwarded-for'] = '127.0.0.1'; req.headers['x-forwarded-host'] = 'localhost';
  assert.equal(auth.identify(req).kind, 'remote'); assert.equal(auth.identify(req).authenticated, false); auth.close();
});
await test('设备持钥重签撤销旧票及其连接，身份响应不含票据', async () => {
  const auth = new RemoteAccess(config); const { ticket, cookie, session } = await login(auth);
  assert.match(ticket.cookie, /HttpOnly; SameSite=Strict; Max-Age=43200; Secure$/u);
  assert.ok(!ticket.cookie.includes(token));
  const req = request({ cookie }), res = new Response(), identity = auth.identify(req);
  assert.equal(identity.kind, 'device'); auth.handle(req, res, identity);
  assert.deepEqual(JSON.parse(res.chunks.join('')), { kind: 'device', authenticated: true });
  let closed = 0; auth.bind(identity, () => closed++);
  const next = await session(); assert.equal(closed, 1);
  assert.equal(auth.identify(req).kind, 'remote');
  assert.equal(auth.identify(request({ cookie: next.cookie.split(';')[0] })).kind, 'device');
});
await test('设备票达到上限后只允许同设备重签，注销后释放名额', async () => {
  let now = Date.now();
  const auth = new RemoteAccess(config, () => now);
  const fixture = attachMobile(auth, config.origin, () => now); fixtures.set(auth, fixture);
  const first = await login(auth);
  for (let i = 1; i < 256; i++) {
    // 逐窗口配对，避免把挑战限流误当成短票上限。
    if (i % 12 === 0) now += 60_001;
    await login(auth);
  }
  const extra = await fixture.pair(); assert.equal(await extra(), null);
  const replacement = await first.session(); assert.ok(replacement);
  assert.equal(auth.identify(request({ cookie: first.cookie })).kind, 'remote');
  const logout = request({ method: 'POST', path: '/api/access/logout', origin: config.origin, cookie: replacement.cookie.split(';')[0] });
  const res = new Response(); auth.handle(logout, res, auth.identify(logout));
  assert.equal(res.status, 200); assert.ok(await extra());
});
await test('设备挑战按地址和全局限流，窗口后恢复', () => {
  let now = Date.now(); const auth = new RemoteAccess(config, () => now);
  const fixture = attachMobile(auth, config.origin, () => now); fixtures.set(auth, fixture);
  const attempt = address => fixture.mobile.challenge({ instanceId: 'invalid' }, address);
  const rejected = status => error => error.status === status;
  for (let i = 0; i < 30; i++) assert.throws(() => attempt('ip-0'), rejected(409));
  assert.throws(() => attempt('ip-0'), rejected(429));
  for (let i = 31; i < 300; i++) assert.throws(() => attempt(`ip-${Math.floor(i / 30)}`), rejected(409));
  assert.throws(() => attempt('another'), rejected(429));
  now += 60_001; assert.throws(() => attempt('ip-0'), rejected(409));
});
await test('重复/畸形 cookie 拒绝，远程 cookie 不转成本机身份', async () => {
  const auth = new RemoteAccess(config); const { cookie } = await login(auth);
  assert.equal(auth.identify(request({ cookie: `${cookie}; ${cookie}` })).authenticated, false);
  assert.equal(auth.identify(request({ cookie: `${REMOTE_COOKIE}=bad` })).authenticated, false);
  assert.equal(auth.identify(request({ host: 'localhost:4317', address: '127.0.0.1', cookie })), null); auth.close();
});
await test('退出撤销当前cookie和多个连接，其他登录保留', async () => {
  const auth = new RemoteAccess(config); const first = await login(auth); const second = await login(auth);
  let closed = 0; const identity = auth.identify(request({ cookie: first.cookie }));
  auth.bind(identity, () => closed++); auth.bind(identity, () => closed++);
  const req = request({ method: 'POST', path: '/api/access/logout', origin: config.origin, cookie: first.cookie }); const res = new Response();
  await auth.handle(req, res, auth.identify(req));
  assert.equal(closed, 2); assert.match(res.headers['set-cookie'], /Max-Age=0/u);
  assert.equal(auth.identify(request({ cookie: first.cookie })).authenticated, false);
  assert.equal(auth.identify(request({ cookie: second.cookie })).authenticated, true); auth.close();
});
await test('token更新立即撤销旧登录/连接，旧token不能登录', async () => {
  const auth = new RemoteAccess(config); const { cookie } = await login(auth); let closed = 0;
  auth.bind(auth.identify(request({ cookie })), () => closed++);
  auth.configure({ ...config, token: `${token}-rotated` });
  assert.equal(closed, 1); assert.equal(auth.identify(request({ cookie })).authenticated, false);
  assert.equal((await legacy(auth)).res.status, 404); assert.equal((await legacy(auth, { body: { token: `${token}-rotated` } })).res.status, 404); auth.close();
});
await test('关闭外部访问撤销远程登录/连接，本机仍可用', async () => {
  const auth = new RemoteAccess(config); const { cookie } = await login(auth); let closed = 0;
  auth.bind(auth.identify(request({ cookie })), () => closed++); auth.configure({ ...config, enabled: false });
  assert.equal(closed, 1); assert.equal(auth.identify(request({ cookie })), null);
  assert.equal(auth.identify(request({ host: 'localhost:4317', address: '127.0.0.1' })).kind, 'local'); auth.close();
});
await test('到期在读取时撤销连接，绑定已失效身份即时关闭', async () => {
  let now = Date.now(); const auth = new RemoteAccess(config, () => now); const { cookie } = await login(auth);
  const identity = auth.identify(request({ cookie })); let closed = 0; auth.bind(identity, () => closed++);
  now += 12 * 60 * 60 * 1000; assert.equal(auth.identify(request({ cookie })).authenticated, false);
  assert.equal(closed, 1); auth.bind(identity, () => closed++); assert.equal(closed, 2); auth.close();
});
await test('重启不恢复旧cookie；身份响应不泄露token', async () => {
  const first = new RemoteAccess(config); const { cookie } = await login(first); first.close();
  const second = new RemoteAccess(config); assert.equal(second.identify(request({ cookie })).authenticated, false);
  const req = request(); const res = new Response(); await second.handle(req, res, second.identify(req));
  assert.deepEqual(JSON.parse(res.chunks.join('')), { kind: 'remote', authenticated: false, remoteEnabled: true }); second.close();
});
await test('旧登录入口无论正文、大小或凭据是否正确均不签票', async () => {
  const auth = new RemoteAccess(config);
  for (const body of [undefined, { token }, { token: 'wrong' }, { token, extra: true }, '{broken', 'x'.repeat(32769)]) {
    const { res } = await legacy(auth, { body });
    assert.equal(res.status, 404); assert.equal(res.headers['set-cookie'], undefined);
  }
  auth.close();
});
await test('对话允许清单覆盖读历史/发送/停止/确认/图片/回放', () => {
  for (const [method, path] of [['GET', '/api/assistant/session'], ['PUT', '/api/assistant/page-state'], ['POST', '/api/assistant/turns'],
    ['POST', '/api/assistant/turns/current/cancel'], ['GET', '/api/events'], ['GET', '/api/assistant/events?after=0&until=10'],
    ['POST', '/api/assistant/authorizations/request-1/decision'], ['POST', '/api/assistant/model-selection/model'], ['GET', '/api/tasks'], ['GET', '/api/sessions/work/session'],
    ['GET', '/api/assistant/model-selection'], ['GET', '/api/inbox'],
    ['POST', '/api/inbox/request-1/decision'], ['POST', '/api/sessions/global-coordinator/images'],
    ['GET', `/api/sessions/global-coordinator/images/${'a'.repeat(64)}/content`]]) assert.equal(remoteRouteAllowed(method, path), true, path);
});
await test('管理/其他会话/方法/资源路径/编码绕过默认拒绝', () => {
  for (const path of ['/api/assistant/confirmations', '/api/assistant/confirmations/external%3Aabc',
    '/api/assistant/confirmations/external%3Aabc/decision', '/api/assistant/confirmations/external%3Aabc/reconcile',
    '/api/inbox/external%3Aabc/reconcile', '/api/assistant/proposals/proposal-1/decision', '/api/reading/books', '/api/projects', '/api/preferences', '/api/runs', '/api/model-settings',
    '/api/authorization-grants', '/api/authorization-requests', '/api/sessions/other/session', '/api/sessions/global-coordinator/session',
    `/api/sessions/other/images/${'a'.repeat(64)}/content`, '/api/assistant/session/extra', '/api/assistant/proposals/abc%2Fdef/decision',
    '/api/assistant/confirmations/abc%2Fdef/decision', '/api/test/reset']) {
    assert.equal(remoteRouteAllowed('GET', path), false, path); assert.equal(remoteRouteAllowed('POST', path), false, path);
  }
  assert.equal(remoteRouteAllowed('DELETE', '/api/assistant/session'), false);
  assert.equal(remoteRouteAllowed('POST', '/api/sessions/work/model-selection/model'), false);
});
await test('正文身份、文件/书籍/跨会话引用及视图上下文越界拒绝', () => {
  for (const body of [{ assistantSessionId: 'other' }, { currentView: { panel: 'workspace' } }, { contextRefs: [{ kind: 'task', taskId: 'x' }] },
    { quote: { sourceKind: 'file' } }, { quote: { sourceKind: 'book' } }, { quote: { sourceSessionId: 'other' } }]) assert.equal(remoteBodyAllowed(body, 'global-coordinator'), false);
  assert.equal(remoteBodyAllowed({ assistantSessionId: 'global-coordinator', currentView: null, contextRefs: [], quote: null }, 'global-coordinator'), true);
  assert.equal(remoteBodyAllowed({ quote: { sourceSessionId: 'global-coordinator', sourceKind: 'message' } }, 'global-coordinator'), true);
  assert.equal(remoteBodyAllowed({ assistantSessionId: 'work', quote: { sourceSessionId: 'work' } }, 'work'), true);
  assert.equal(remoteBodyAllowed({ assistantSessionId: 'global-coordinator' }, 'work'), false);
});

function sourceEvents() {
  const events = Array.from({ length: 1100 }, (_, index) => ({ cursor: String(index + 1), assistantSessionId: index === 1050 ? 'global-coordinator' : 'other', type: 'fixture', data: {} }));
  const listeners = new Set();
  const repository = { listAfter(cursor, limit, sessionId) { return events.filter(event => Number(event.cursor) > Number(cursor) && (!sessionId || event.assistantSessionId === sessionId)).slice(0, limit); } };
  const stream = { subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); } };
  return { events, listeners, repository, stream };
}
await test('SSE 实时与回放均经可见会话过滤，整页不可见也能续读', () => {
  const source = sourceEvents(); const chunks = [];
  const release = streamPublicEvents({ send: chunk => chunks.push(chunk), isClosed: () => false }, { initialCursor: '0', eventRepository: source.repository, eventStream: source.stream, project: event => scope.session(event.assistantSessionId) ? event : null });
  assert.equal(chunks.length, 1); assert.match(chunks[0], /"cursor":"1051"/u); assert.ok(!chunks.join('').includes('"assistantSessionId":"other"'));
  for (const event of [{ cursor: '1101', assistantSessionId: 'other' }, { cursor: '1102', assistantSessionId: 'global-coordinator' }, { cursor: '1102', assistantSessionId: 'global-coordinator' }]) for (const listener of source.listeners) listener(event);
  assert.equal(chunks.length, 2);
  for (const send of source.listeners) send({ cursor: '1103', assistantSessionId: 'work' });
  assert.equal(chunks.length, 3); assert.match(chunks[2], /"assistantSessionId":"work"/u);
  release(); assert.equal(source.listeners.size, 0);
});
await test('本机SSE仍含全部会话事件', () => {
  const source = sourceEvents(); const chunks = [];
  const release = streamPublicEvents({ send: chunk => chunks.push(chunk), isClosed: () => false }, { initialCursor: '0', eventRepository: source.repository, eventStream: source.stream });
  assert.equal(chunks.length, 1100); release();
});
await test('设备流仅转发获准的非定向变更，不登记窗口，撤销清理订阅', async () => {
  const source = sourceEvents(); const listeners = new Set(); let revoke;
  const routes = createEventStreamRequestHandler({ eventRepository: source.repository, eventStream: source.stream, workbenchEvents: { subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); } } });
  const req = request({ path: '/api/events?after=0&windowId=remote-window' }); const res = new Response();
  await routes.handle(req, res, { scope, bind: close => { revoke = close; return () => {}; } });
  assert.equal(res.status, 200); assert.equal(listeners.size, 1);
  assert.match(res.chunks.join(''), /"type":"workbench\.connected","seq":1,"windowId":null/u);
  const count = res.chunks.length;
  for (const send of listeners) {
    send({ type: 'inbox.changed' }, {});
    send({ type: 'coordinator-project.changed' }, { targetWindowId: 'remote-window' });
    assert.equal(res.chunks.length, count);
    send({ type: 'coordinator-project.changed' }, {});
    assert.match(res.chunks.at(-1), /"type":"coordinator-project\.changed","seq":2/u);
    send({ type: 'daily.changed' }, {});
    assert.match(res.chunks.at(-1), /"type":"daily\.changed","seq":3/u);
  }
  assert.doesNotMatch(res.chunks.join(''), /remote-window/u);
  assert.equal(routes.activeConnectionCount(), 1); revoke(); assert.equal(listeners.size, 0); assert.equal(routes.activeConnectionCount(), 0); assert.equal(source.listeners.size, 0);
});
await test('本机工作台订阅保持，断连释放', async () => {
  const source = sourceEvents(); let subscriptions = 0;
  const routes = createEventStreamRequestHandler({ eventRepository: source.repository, eventStream: source.stream, workbenchEvents: { subscribe() { subscriptions++; return () => subscriptions--; }, nextSeq: () => 1 } });
  const res = new Response(); await routes.handle(request({ path: '/api/events?after=1100' }), res);
  assert.equal(subscriptions, 1); assert.match(res.chunks.join(''), /workbench.connected/u); routes.disconnectAll(); assert.equal(subscriptions, 0);
});
await test('背压积压超限或关闭后不再写数据', () => {
  const req = request(); const res = new Response(); res.write = function (chunk) { this.chunks.push(chunk); return false; };
  let sink; let cleanups = 0;
  const connection = createSseConnection({ request: req, response: res, heartbeatMs: 10000, maxQueuedEvents: 2, maxQueuedBytes: 1000, onClose() {}, open(value) { sink = value; return () => cleanups++; } });
  connection.start(); sink.send('one'); sink.send('two'); sink.send('three');
  assert.equal(connection.isClosed(), true); assert.equal(cleanups, 1); const count = res.chunks.length; sink.send('after'); assert.equal(res.chunks.length, count);
});

const fixture = join(output, 'remote-assets-fixture');
await mkdir(join(fixture, 'assets'), { recursive: true }); await writeFile(join(fixture, 'index.html'), '<html>fixture</html>'); await writeFile(join(fixture, 'assets', 'app-123.js'), 'console.log("fixture")');
await symlink('app-123.js', join(fixture, 'assets', 'linked.js')).catch(() => undefined);
await test('公开页面/构建资源可用，拒绝源码/穿越/符号链接', async () => {
  const assets = createWebAssetsHandler(fixture);
  const home = new Response(); assert.equal(await assets(request({ path: '/' }), home), true); assert.equal(home.status, 200); assert.match(home.headers['content-security-policy'], /frame-ancestors 'none'/u);
  const script = new Response(); assert.equal(await assets(request({ path: '/assets/app-123.js' }), script), true); assert.match(script.headers['content-type'], /javascript/u);
  for (const path of ['/package.json', '/src/main.ts', '/assets/linked.js', '/assets/../package.json', '/assets/.secret.js', '/assets/app-123.js.map', '/workspace']) assert.equal(await assets(request({ path }), new Response()), false, path);
});
await rm(fixture, { recursive: true, force: true });
await mkdir(output, { recursive: true });
const report = { environment: { node: process.version, platform: process.platform, architecture: process.arch, network: 'not used', childProcesses: 'not created' },
  contractFixture: 'built contracts and server; in-memory SQLite, HTTP request and response doubles',
  results, passed: results.filter(value => value.passed).length, failed: results.filter(value => !value.passed).length,
  notVerified: ['npm build/typecheck', 'full HTTP router integration', 'React/browser/mobile E2E', 'real model', 'real LAN/HTTPS reverse proxy', 'complete local workbench regression'] };
await writeFile(join(output, 'remote-native-validation.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ passed: report.passed, failed: report.failed, evidence: join(output, 'remote-native-validation.json') }));
if (report.failed) process.exitCode = 1;
