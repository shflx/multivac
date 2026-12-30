import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { request, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { MobileChallenge, MobileDevices, MobileFailureBody, MobileQr, MobileSession, NotificationChannelListSchema,
  type MobileOp, type MobileStart } from '@multivac/contracts';
import QRCode from 'qrcode';
import { mobileTranscript } from '../src/application/mobile-access-service.js';
import { createMultivacApplication } from '../src/bootstrap/application.js';
import { checkSchema } from '../src/modules/validation.js';
import { mobileHmac } from '../src/modules/mobile/authentication.js';
import { openEventStream } from './fixtures/sse-client.js';
import { testApplicationEnvironment } from './fixtures/test-environment.js';

const token = 'a'.repeat(32);
const nonce = () => randomBytes(32).toString('base64url');
type Reply = { status: number; headers: IncomingHttpHeaders; body: unknown };

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'mv-integration-'));
  const env = { ...testApplicationEnvironment(root), MULTIVAC_REMOTE_ENABLED: '1', MULTIVAC_REMOTE_TOKEN: token };
  const webRoot = join(root, 'web');
  mkdirSync(webRoot);
  writeFileSync(join(webRoot, 'mobile-manifest.json'), JSON.stringify({ protocol: 1, minBridge: 2, maxBridge: 2, webBuild: 'integration' }));
  const qr = t.mock.method(QRCode, 'toBuffer');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let port = 0;
  let app: ReturnType<typeof createMultivacApplication> | undefined;
  async function open() {
    app = createMultivacApplication(env, { webRoot });
    await app.ready;
    app.server.listen(port, '127.0.0.1');
    await once(app.server, 'listening');
    const address = app.server.address();
    assert.ok(address && typeof address === 'object');
    port = address.port;
    return app.paths;
  }
  async function close() {
    if (!app) return;
    const { server } = app;
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await app.close();
    app = undefined;
  }
  t.after(async () => { await close(); rmSync(root, { recursive: true, force: true }); });
  const paths = await open();
  const host = `100.64.0.8:${port}`, origin = `http://${host}`;
  const local = { origin: `http://127.0.0.1:${port}` };
  const remote = { host, origin };
  function http(path: string, headers: Record<string, string>, body?: unknown, method = body ? 'POST' : 'GET') {
    return new Promise<Reply>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, path, method, agent: false,
        headers: { ...headers, 'content-type': 'application/json' } }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const data = Buffer.concat(chunks);
          resolve({ status: res.statusCode ?? 0, headers: res.headers,
            body: res.headers['content-type']?.includes('application/json') ? JSON.parse(data.toString()) : data });
        });
      });
      req.on('error', reject); req.end(JSON.stringify(body));
    });
  }
  async function pair() {
    const image = await http('/api/mobile/pairing-qr', local, { origin });
    assert.equal(image.status, 200);
    assert.equal(image.headers['content-type'], 'image/png');
    // 捕获真实编码器输入，代替手机摄像头扫码。
    const data: unknown = JSON.parse(String(qr.mock.calls.at(-1)?.arguments[0]));
    assert.ok(checkSchema(MobileQr, data));
    const { deviceId, instanceId } = data;
    let key: Buffer = Buffer.from(data.key, 'base64url');
    function start(op: MobileOp): MobileStart {
      return { deviceId, instanceId, protocol: 1, bridge: 2, op, origin, clientNonce: nonce() };
    }
    async function prove(input: MobileStart, ...args: string[]) {
      const challenge = await http('/api/mobile/challenge', remote, input);
      assert.equal(challenge.status, 200);
      assert.ok(checkSchema(MobileChallenge, challenge.body));
      const { serverNonce, serverProof } = challenge.body;
      const transcript = mobileTranscript(input, serverNonce);
      assert.equal(serverProof, mobileHmac(key, 'mv/server/1', ...transcript).toString('base64url'));
      return { serverNonce, clientProof: mobileHmac(key, 'mv/client/1', ...transcript, ...args).toString('base64url') };
    }
    const input = start('pair'), name = '集成手机';
    assert.equal((await http('/api/mobile/pair', remote, { ...await prove(input, name), name })).status, 200);
    key = mobileHmac(key, 'mv/active/1', input.clientNonce);
    async function session() {
      const reply = await http('/api/mobile/session', remote, await prove(start('session')));
      assert.equal(reply.status, 200);
      assert.ok(checkSchema(MobileSession, reply.body));
      assert.equal(reply.body.pushConfigured, false);
      assert.equal(reply.body.webBuild, 'integration');
      const cookie = reply.headers['set-cookie']?.[0];
      assert.ok(cookie && cookie.includes('Max-Age=43200'));
      return { ...remote, cookie: cookie.split(';')[0]! };
    }
    async function push(revision: number, state: 'ready' | 'denied' | 'removed') {
      const token = state === 'ready' ? 'test-token' : '';
      const proof = await prove(start('push'), String(revision), state, token);
      return http('/api/mobile/push', remote, { ...proof, revision, state, ...(token && { token }) }, 'PUT');
    }
    async function channel() {
      const { body } = await http('/api/notification-channels', local);
      assert.ok(checkSchema(NotificationChannelListSchema, body));
      const item = body.items.find(c => c.id === `fcm:${deviceId}`);
      assert.ok(item);
      return item;
    }
    async function invalid() {
      const reply = await http('/api/mobile/challenge', remote, start('session'));
      assert.equal(reply.status, 401);
      assert.ok(checkSchema(MobileFailureBody, reply.body));
      assert.equal(reply.body.error.code, 'DEVICE_INVALID');
    }
    async function unpair() {
      assert.equal((await http('/api/mobile/unpair', remote, await prove(start('unpair')))).status, 200);
    }
    return { deviceId, session, push, channel, invalid, unpair };
  }
  return { paths, http, pair, local, port, advance() { now += 13 * 3600_000; },
    async restart(value = token, offline?: () => void) { await close(); offline?.(); env.MULTIVAC_REMOTE_TOKEN = value; await open(); } };
}

test('本机手机渠道接受转义冒号，拒绝非法路径段', async t => {
  const f = await fixture(t), phone = await f.pair();
  const records = (id: string) => f.http(`/api/notification-channels/${id}/deliveries`, f.local);
  const id = `fcm:${phone.deviceId}`;
  assert.equal((await records(id)).status, 200);
  assert.equal((await records(encodeURIComponent(id))).status, 200);
  for (const invalid of ['%ZZ', 'fcm%2Fbad', 'fcm%253Abad']) {
    assert.ok([400, 404].includes((await records(invalid)).status));
  }
});

test('未配置 Firebase：配对后重启、超过 12 小时仍可换票，停机轮换访问 token 后拒绝', async t => {
  const f = await fixture(t), phone = await f.pair();
  const first = await phone.session();
  const business = '/api/assistant/session';
  assert.equal((await f.http(business, first)).status, 200);
  await f.restart();
  assert.equal((await f.http(business, first)).status, 401);
  const next = await phone.session();
  assert.equal((await f.http(business, next)).status, 200);
  f.advance();
  assert.equal((await f.http(business, next)).status, 401);
  assert.equal((await f.http(business, await phone.session())).status, 200);
  await f.restart('b'.repeat(32));
  await phone.invalid();
  await f.restart();
  await phone.invalid();
});

test('设备始终受远程白名单限制，本机撤销断开真实 SSE 并拒绝下一请求', async t => {
  const f = await fixture(t), phone = await f.pair(), headers = await phone.session();
  assert.equal((await f.http('/api/tasks', headers)).status, 200);
  for (const path of ['/api/runs', '/api/terminals', '/api/notification-channels', '/api/mobile/devices']) {
    assert.equal((await f.http(path, headers)).status, 403, path);
  }
  const options = await f.http('/api/mobile/devices', f.local, undefined, 'OPTIONS');
  assert.equal(options.status, 405);
  assert.equal(options.headers['access-control-allow-origin'], undefined);
  const stream = openEventStream(f.port, '/api/events?after=0', headers);
  try {
    assert.equal((await stream.response).status, 200);
    assert.equal((await f.http(`/api/mobile/devices/${phone.deviceId}/revoke`, f.local, {})).status, 200);
    await stream.waitForEnd();
    assert.equal((await f.http('/api/assistant/session', headers)).status, 401);
    await phone.invalid();
  } finally { stream.close(); }
});

test('登记丢失按同版对账；每次退出 ready 仅重置一次，重复请求不重复重置', async t => {
  const f = await fixture(t), phone = await f.pair();
  const initial = (await phone.channel()).bindingGeneration;
  for (const [revision, state, delta] of [[1, 'ready', 0], [2, 'denied', 1], [3, 'ready', 1], [4, 'removed', 2], [5, 'ready', 2]] as const) {
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal((await phone.push(revision, state)).status, 200);
      assert.equal((await phone.channel()).bindingGeneration, initial + delta);
    }
  }
  unlinkSync(join(f.paths.dataDir, 'private', 'fcm', 'tokens', `${phone.deviceId}.5`));
  const stale = await phone.push(5, 'ready');
  assert.equal(stale.status, 409);
  assert.ok(checkSchema(MobileFailureBody, stale.body));
  assert.equal(stale.body.error.code, 'STALE_PUSH');
  assert.equal((await phone.push(6, 'ready')).status, 200);
  assert.equal((await phone.channel()).bindingGeneration, initial + 3);
  await phone.unpair();
  await phone.invalid();
  const { body } = await f.http('/api/notification-channels', f.local);
  assert.ok(checkSchema(NotificationChannelListSchema, body));
  assert.ok(!body.items.some(item => item.id === `fcm:${phone.deviceId}`));
});

test('旧库升级自动备份，重复启动不重复迁移且保留配对', async t => {
  const f = await fixture(t), path = f.paths.databasePath;
  await f.restart(token, () => {
    const db = new DatabaseSync(path);
    try {
      db.exec(`DROP TABLE mobile_device; DROP TABLE mobile_auth_epoch;
        DELETE FROM schema_migrations WHERE version=(SELECT MAX(version) FROM schema_migrations)`);
    } finally { db.close(); }
  });
  const phone = await f.pair();
  await f.restart();
  const { body } = await f.http('/api/mobile/devices', f.local);
  assert.ok(checkSchema(MobileDevices, body));
  assert.deepEqual(body.items.map(item => item.deviceId), [phone.deviceId]);
  assert.equal(readdirSync(dirname(path)).filter(file => file.endsWith('.bak')).length, 1);
});
