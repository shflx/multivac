import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import type { MobileOp, MobileQr, MobileStart } from '@multivac/contracts';
import { fakeMobilePush } from '../../../packages/contracts/tests/mobile-fakes.js';
import { createMobileRequestHandler } from '../src/adapters/http/mobile-routes.js';
import { RemoteAccess, type RequestAccess } from '../src/adapters/http/remote-access.js';
import { MobileAccessService, mobileTranscript } from '../src/application/mobile-access-service.js';
import { mobileRoot } from '../src/storage/mobile-epoch.js';
import { mobileHmac, mobileInput } from '../src/modules/mobile/authentication.js';
import { MOBILE_MIGRATION, SqliteMobileRepository } from '../src/storage/sqlite-mobile-repository.js';
import { SqliteNotificationChannelRepository } from '../src/storage/sqlite-notification-channel-repository.js';
import { NOTIFICATION_CHANNEL_MIGRATION } from '../src/storage/notification-channel-schema.js';

const instanceId = '00112233445566778899aabb';
const token = 'a'.repeat(32);
const name = '手机A';
const nonce = () => randomBytes(32).toString('base64url');
const sign = (key: Buffer, ...args: string[]) => mobileHmac(key, ...args).toString('base64url');

test('跨端向量：长度按 UTF-8 字节计数，逐字节验证两种派生、双向输入和证明', () => {
  const file = new URL('../../../packages/contracts/tests/fixtures/mobile-hmac.json', import.meta.url);
  for (const { rootHex, start, serverNonce, args, pairNonce, expected } of JSON.parse(readFileSync(file, 'utf8'))) {
    const k0 = mobileHmac(Buffer.from(rootHex, 'hex'), 'mv/device/1', start.instanceId, start.deviceId, start.origin);
    const k = mobileHmac(k0, 'mv/active/1', pairNonce);
    const key = start.op === 'pair' ? k0 : k;
    const transcript = mobileTranscript(start, serverNonce);
    const server = ['mv/server/1', ...transcript], client = ['mv/client/1', ...transcript, ...args];
    assert.deepEqual({ k0Hex: k0.toString('hex'), kHex: k.toString('hex'), serverInputHex: mobileInput(...server).toString('hex'),
      clientInputHex: mobileInput(...client).toString('hex'), serverProof: sign(key, ...server), clientProof: sign(key, ...client) }, expected);
    for (const change of [{ origin: 'http://100.64.0.8:3211' }, { protocol: 2 }, { bridge: start.bridge + 1 }]) {
      assert.notEqual(sign(key, 'mv/client/1', ...mobileTranscript({ ...start, ...change }, serverNonce), ...args), expected.clientProof);
    }
  }
});

type Phone = { deviceId: string; key: Buffer };
type Reply = { status: number; headers: IncomingHttpHeaders; payload: Buffer; cookie: string; json: ReturnType<typeof JSON.parse> };

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'mv-mobile-'));
  const manifest = join(dir, 'mobile-manifest.json');
  writeFileSync(manifest, JSON.stringify({ protocol: 1, minBridge: 2, maxBridge: 2, webBuild: 'test' }));
  let now = Date.now();
  const clock = () => now;
  function open(value: string) {
    const db = new DatabaseSync(join(dir, 'test.db'));
    db.exec('CREATE TABLE IF NOT EXISTS inbox_notification(id TEXT PRIMARY KEY) STRICT;');
    db.exec(NOTIFICATION_CHANNEL_MIGRATION);
    db.exec(MOBILE_MIGRATION);
    const channels = new SqliteNotificationChannelRepository(db);
    const repository = new SqliteMobileRepository(db, channels, instanceId);
    const remote = new RemoteAccess({ token: value, enabled: true, origin: '', host: '0.0.0.0' }, clock, `multivac_remote_${instanceId}`);
    const service = new MobileAccessService(repository, remote, {
      loadRoot: (id, create) => mobileRoot(dir, id, create), webRoot: dir, now: clock, monotonic: clock,
    });
    const push = fakeMobilePush(service);
    const invalidated: string[] = [];
    push.invalidate = id => { invalidated.push(id); };
    service.attachPush(push);
    return { db, channels, remote, service, push, invalidated, handler: createMobileRequestHandler(service, remote) };
  }
  let app = open(token);
  function close() { app.remote.close(); app.db.close(); }
  function restart(value = token) { close(); app = open(value); }
  let onPartial: (() => void) | undefined;
  const streams: Extract<RequestAccess, { authenticated: true }>[] = [];
  const server = createServer((req, res) => {
    const access = app.remote.identify(req);
    if (!access) { res.writeHead(403); res.end(); return; }
    if (req.url === '/stream' && access.authenticated) {
      streams.push(access);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': ready\n\n');
      res.on('close', app.remote.bind(access, () => res.end()));
    } else if (req.url?.startsWith('/api/access')) void app.remote.handle(req, res, access);
    else {
      void app.handler(req, res, new URL(req.url!, 'http://localhost').pathname);
      if (onPartial) { req.once('data', onPartial); onPartial = undefined; }
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { close(); server.close(); server.closeAllConnections(); rmSync(dir, { recursive: true, force: true }); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const port = address.port;
  const host = `100.64.0.8:${port}`, origin = `http://${host}`;
  function call(path: string, body?: unknown, options: { local?: boolean; cookie?: string; partial?: () => void; method?: string; type?: string } = {}) {
    const target = options.local ? `127.0.0.1:${port}` : host;
    const method = options.method ?? (body === undefined ? 'GET' : path === 'push' ? 'PUT' : 'POST');
    return new Promise<Reply>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, method, path: path.startsWith('/') ? path : `/api/mobile/${path}`,
        headers: { host: target, origin: `http://${target}`, 'content-type': options.type ?? 'application/json',
          ...(options.cookie ? { cookie: options.cookie } : {}) } }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const payload = Buffer.concat(chunks), headers = res.headers;
          resolve({ status: res.statusCode!, headers, payload, cookie: headers['set-cookie']?.[0]?.split(';')[0] ?? '',
            json: headers['content-type']?.includes('json') ? JSON.parse(payload.toString()) : null });
        });
      });
      req.on('error', reject);
      if (options.partial) {
        onPartial = () => { options.partial!(); req.end(JSON.stringify(body)); };
        req.write(' ');
      } else req.end(JSON.stringify(body));
    });
  }
  function stream(cookie: string) {
    return new Promise<{ access: Extract<RequestAccess, { authenticated: true }>; ended: Promise<void>; closed: boolean }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/stream', headers: { host, cookie } }, res => {
        assert.equal(res.statusCode, 200);
        const handle = { access: streams.at(-1)!, closed: false, ended: new Promise<void>(done => res.on('end', () => { handle.closed = true; done(); })) };
        res.resume(); resolve(handle);
      });
      req.on('error', reject); req.end();
    });
  }
  function start(deviceId: string, op: MobileOp): MobileStart {
    return { protocol: 1, bridge: 2, op, instanceId, deviceId, origin, clientNonce: nonce() };
  }
  async function proof(phone: Phone, op: MobileOp, ...args: string[]) {
    const input = start(phone.deviceId, op);
    const challenge = await call('challenge', input);
    assert.equal(challenge.status, 200, challenge.json?.error?.code);
    const { serverNonce, serverProof } = challenge.json;
    const transcript = mobileTranscript(input, serverNonce);
    assert.equal(serverProof, sign(phone.key, 'mv/server/1', ...transcript));
    return { serverProof, input, finish: { serverNonce, clientProof: sign(phone.key, 'mv/client/1', ...transcript, ...args) } };
  }
  async function scan(qr: MobileQr) {
    const key = Buffer.from(qr.key, 'base64url');
    const { input, finish } = await proof({ deviceId: qr.deviceId, key }, 'pair', name);
    return { body: { ...finish, name }, phone: { deviceId: qr.deviceId, key: mobileHmac(key, 'mv/active/1', input.clientNonce) } };
  }
  async function pair() {
    const { body, phone } = await scan(app.service.qr(origin));
    assert.equal((await call('pair', body)).status, 200);
    return phone;
  }
  async function session(phone: Phone) {
    const result = await call('session', (await proof(phone, 'session')).finish);
    assert.equal(result.status, 200);
    assert.equal(result.headers['set-cookie']?.length, 1);
    assert.equal(result.headers['set-cookie']?.[0], `${result.cookie}; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200`);
    assert.equal(result.json.cookieName, `multivac_remote_${instanceId}`);
    assert.equal(Date.parse(result.json.expiresAt) - Date.parse(result.json.serverTime), 43_200_000);
    return result.cookie;
  }
  async function checkAnonymous() {
    const login = await call('/api/access/login', { token });
    assert.equal(login.status, 404);
    assert.equal(login.headers['set-cookie'], undefined);
    assert.deepEqual((await call('/api/access')).json, { kind: 'remote', authenticated: false, remoteEnabled: true });
    assert.deepEqual((await call('/api/access', undefined, { local: true })).json, { kind: 'local', authenticated: true });
  }
  const authenticated = async (cookie: string) => (await call('/api/access', undefined, { cookie })).json.authenticated;
  return { get app() { return app; }, dir, manifest, origin, call, start, proof, scan, pair, session, authenticated, restart, stream, checkAnonymous,
    advance(ms: number) { now += ms; } };
}

test('本机二维码为不缓存的 PNG；非本机、错端口、Cookie、查询、错误类型和超限正文拒绝', async t => {
  const f = await fixture(t), local = { local: true };
  const body = { origin: f.origin };
  const image = await f.call('pairing-qr', body, local);
  assert.equal(image.status, 200);
  assert.equal(image.headers['cache-control'], 'no-store');
  assert.ok(image.headers['x-pair-expires-at']);
  assert.equal(image.payload.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal((await f.call('pairing-qr', body)).status, 403);
  assert.equal((await f.call('pairing-qr', { origin: 'http://100.64.0.8' }, local)).status, 409);
  assert.equal((await f.call('devices', undefined, { ...local, method: 'OPTIONS' })).status, 405);
  assert.equal((await f.call('devices?test', undefined, local)).status, 400);
  assert.equal((await f.call('challenge', {}, { cookie: 'x=y' })).status, 403);
  assert.equal((await f.call('challenge', {}, { type: 'text/plain' })).status, 415);
  assert.equal((await f.call('challenge', { data: 'z'.repeat(16_384) })).status, 413);
  assert.equal((await f.call('challenge', { extra: 1 })).status, 400);
});

test('同一手机跨 13 小时、跨重启重新证明；设备旧票到期、重启失效，暂停保留，停机换密不复活', async t => {
  const f = await fixture(t);
  const phone = await f.pair();
  await f.checkAnonymous();
  const cookie = await f.session(phone);
  assert.deepEqual((await f.call('/api/access', undefined, { cookie })).json, { kind: 'device', authenticated: true });
  f.advance(13 * 3_600_000);
  assert.equal(await f.authenticated(cookie), false);
  const renewed = await f.session(phone);
  assert.ok(await f.authenticated(renewed));
  f.restart();
  assert.equal(await f.authenticated(renewed), false);
  await f.checkAnonymous();
  assert.ok(await f.authenticated(await f.session(phone)));
  const config = f.app.remote.settings();
  f.app.remote.configure({ ...config, enabled: false, token: '' });
  assert.equal(f.app.service.snapshot(phone.deviceId)?.active, false);
  const devices = (await f.call('devices', undefined, { local: true })).json;
  assert.equal(devices.enabled, false); assert.equal(devices.items[0].name, name); assert.ok(devices.items[0].lastConnectedAt);
  f.app.remote.configure(config);
  assert.ok(await f.authenticated(await f.session(phone)));
  f.restart('b'.repeat(32));
  assert.equal(f.app.service.snapshot(phone.deviceId), null);
  assert.deepEqual(f.app.invalidated, [phone.deviceId]);
  f.restart();
  assert.equal((await f.call('challenge', f.start(phone.deviceId, 'session'))).json.error.code, 'DEVICE_INVALID');
});

test('并发扫码仅一个获胜，复扫拒绝，只有获胜盐能产生正确的续签证明；刷新或过期拒绝', async t => {
  const f = await fixture(t);
  const qr = f.app.service.qr(f.origin);
  const scans = await Promise.all([f.scan(qr), f.scan(qr)]);
  const replies = await Promise.all(scans.map(scan => f.call('pair', scan.body)));
  const winner = replies.findIndex(reply => reply.status === 200);
  assert.notEqual(winner, -1); assert.equal(replies[1 - winner]!.json.error.code, 'PAIR_USED');
  assert.equal((await f.call('challenge', f.start(qr.deviceId, 'pair'))).json.error.code, 'PAIR_USED');
  assert.ok(await f.session(scans[winner]!.phone));
  const { input, finish } = await f.proof(scans[winner]!.phone, 'session');
  const clientProof = sign(scans[1 - winner]!.phone.key, 'mv/client/1', ...mobileTranscript(input, finish.serverNonce));
  assert.equal((await f.call('session', { ...finish, clientProof })).json.error.code, 'BAD_PROOF');
  const previous = f.app.service.qr(f.origin), current = f.app.service.qr(f.origin);
  assert.equal((await f.call('challenge', f.start(previous.deviceId, 'pair'))).json.error.code, 'PAIR_EXPIRED');
  f.advance(121_000);
  assert.equal((await f.call('challenge', f.start(current.deviceId, 'pair'))).json.error.code, 'PAIR_EXPIRED');
});

test('撤销与换票读体交错，立即断开对应 SSE，迟到 bind 关闭；其他设备独立撤销', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const first = await f.pair(), second = await f.pair();
  const old = await f.session(first), replaced = await f.stream(old);
  const cookie = await f.session(first);
  await replaced.ended;
  const a = await f.stream(cookie), b = await f.stream(await f.session(second));
  const third = await f.stream(await f.session(await f.pair()));
  const { finish } = await f.proof(first, 'session');
  const result = await f.call('session', finish, { partial: () => f.app.service.revoke(first.deviceId) });
  assert.notEqual(result.status, 200); assert.equal(result.cookie, '');
  await a.ended;
  let late = false; f.app.remote.bind(a.access, () => { late = true; });
  assert.ok(late); assert.equal(b.closed, false); assert.equal(third.closed, false);
  assert.equal(await f.authenticated(cookie), false);
  assert.equal((await f.call(`devices/${first.deviceId}/revoke`, {}, { local: true })).status, 200);
  assert.equal((await f.call('challenge', f.start(first.deviceId, 'session'))).status, 401);
  assert.equal((await f.call('unpair', (await f.proof(second, 'unpair')).finish)).status, 200);
  await b.ended; assert.equal(third.closed, false);
});

test('证明方向、用途和载荷不可互换，失败和成功均消费；挑战超时、容量与版本门禁', async t => {
  const f = await fixture(t), phone = await f.pair();
  const a = await f.proof(phone, 'session');
  assert.equal((await f.call('session', { ...a.finish, clientProof: a.serverProof })).json.error.code, 'BAD_PROOF');
  assert.equal((await f.call('session', a.finish)).json.error.code, 'CHALLENGE_EXPIRED');
  assert.equal((await f.call('unpair', (await f.proof(phone, 'session')).finish)).json.error.code, 'BAD_PROOF');
  const push = (await f.proof(phone, 'push', '1', 'ready', 'abc')).finish;
  assert.equal((await f.call('push', { ...push, revision: 1, state: 'ready', token: 'xyz' })).json.error.code, 'BAD_PROOF');
  const b = await f.proof(phone, 'session');
  assert.equal((await f.call('session', b.finish)).status, 200);
  assert.equal((await f.call('session', b.finish)).status, 410);
  const c = await f.proof(phone, 'session');
  f.advance(30_001);
  assert.equal((await f.call('session', c.finish)).status, 410);
  const start = f.start(phone.deviceId, 'session');
  assert.equal((await f.call('challenge', { ...start, bridge: 1 })).json.error.code, 'UPDATE_APP');
  assert.equal((await f.call('challenge', { ...start, bridge: 3 })).json.error.code, 'UPDATE_SERVER');
  writeFileSync(f.manifest, JSON.stringify({ protocol: 1, minBridge: 3, maxBridge: 3, webBuild: 'new' }));
  assert.equal((await f.call('challenge', start)).json.error.code, 'UPDATE_APP');
  unlinkSync(f.manifest);
  assert.equal((await f.call('challenge', start)).json.error.code, 'WEB_UNAVAILABLE');
  for (let i = 0; i < 4; i++) await f.proof(phone, 'unpair');
  assert.equal((await f.call('challenge', f.start(phone.deviceId, 'unpair'))).status, 429);
});

test('推送引用受 revision 与异步撤销保护；配置来回切换使未读完的请求失效', async t => {
  const f = await fixture(t), phone = await f.pair();
  const update = async (revision: number) => f.call('push', { ...(await f.proof(phone, 'push', String(revision), 'ready', 'secret')).finish,
    state: 'ready', token: 'secret', revision });
  assert.equal((await update(2)).status, 200);
  assert.equal((await update(1)).json.error.code, 'STALE_PUSH');
  assert.equal(f.app.service.snapshot(phone.deviceId)?.revision, 2);
  const config = f.app.remote.settings();
  const response = await f.call('challenge', f.start(phone.deviceId, 'session'), { partial: () => {
    f.app.remote.configure({ ...config, enabled: false }); f.app.remote.configure(config);
  } });
  assert.equal(response.status, 403);
  f.app.push.update = async (input, generation) => {
    await Promise.resolve(); f.app.service.revoke(phone.deviceId); f.app.service.commitPush(input, generation);
  };
  assert.equal((await update(3)).json.error.code, 'DEVICE_INVALID');
  assert.equal(f.app.service.snapshot(phone.deviceId), null);
  assert.deepEqual(f.app.invalidated, [phone.deviceId]);
});

test('挑战按真实对端独立限频，身份查询仍可用，下一分钟恢复', async t => {
  const f = await fixture(t);
  const input = f.start(f.app.service.qr(f.origin).deviceId, 'session');
  for (let i = 0; i < 30; i++) assert.equal((await f.call('challenge', input)).status, 401);
  const limited = await f.call('challenge', input);
  assert.equal(limited.status, 429); assert.equal(limited.headers['retry-after'], '60');
  await f.checkAnonymous();
  f.advance(60_000);
  assert.equal((await f.call('challenge', input)).status, 401);
});

test('已有代次缺根或根等长损坏：设备不可用，不重置也不回退到 token 登录', async t => {
  const f = await fixture(t), phone = await f.pair();
  const path = join(f.dir, 'private', 'mobile', `${instanceId}.key`);
  const saved = readFileSync(path);
  writeFileSync(path, randomBytes(32)); f.restart();
  assert.equal((await f.call('challenge', f.start(phone.deviceId, 'session'))).json.error.code, 'MOBILE_UNAVAILABLE');
  assert.equal(f.app.service.snapshot(phone.deviceId)?.active, false);
  unlinkSync(path); f.restart();
  assert.equal((await f.call('devices', undefined, { local: true })).status, 503);
  await f.checkAnonymous();
  writeFileSync(path, saved, { mode: 0o600, flag: 'wx' }); f.restart();
  assert.ok(await f.session(phone));
});
