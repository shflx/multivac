import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import QRCode from 'qrcode';
import { openEventStream } from './fixtures/sse-client.js';
import { SessionModelCommandResultSchema, SessionModelOptionsSchema, MobileChallenge, MobileQr, type MobileStart } from '@multivac/contracts';
import { mobileTranscript } from '../src/application/mobile-access-service.js';
import { createMultivacApplication } from '../src/bootstrap/application.js';
import { checkSchema } from '../src/modules/validation.js';
import { mobileHmac } from '../src/modules/mobile/authentication.js';
import { testApplicationEnvironment } from './fixtures/test-environment.js';

test('仅 bridge 2 持钥设备可签票，公开身份无内部凭据，重签、注销、到期、暂停和轮换同步撤销', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mv-device-pairing-'));
  const token = randomBytes(32).toString('hex');
  const manifest = (bridge: number) => writeFileSync(join(root, 'mobile-manifest.json'),
    JSON.stringify({ protocol: 1, minBridge: bridge, maxBridge: bridge, webBuild: 'pairing' }));
  const qr = t.mock.method(QRCode, 'toBuffer');
  let offset = 0;
  const clock = Date.now;
  t.mock.method(Date, 'now', () => clock() + offset);
  const app = createMultivacApplication({ ...testApplicationEnvironment(root), MULTIVAC_REMOTE_ENABLED: '1', MULTIVAC_REMOTE_TOKEN: token }, { webRoot: root });
  const { server, remoteAccess } = app;
  t.after(async () => {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await app.close(); rmSync(root, { recursive: true, force: true });
  });
  await app.ready;
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const { port } = address, host = `100.64.0.8:${port}`, origin = `http://${host}`;
  const local = { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` };
  const remote = { host, origin };
  function call(path: string, body?: unknown, headers: Record<string, string> = remote) {
    return new Promise<{ status: number; body: unknown; cookie?: string }>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, path: `/api/${path}`, agent: false, method: body ? 'POST' : 'GET',
        headers: { ...headers, 'content-type': 'application/json' } }, res => {
        const chunks: Buffer[] = [];
        res.on('data', data => chunks.push(data));
        res.on('end', () => {
          const cookie = res.headers['set-cookie']?.[0];
          resolve({ status: res.statusCode!, ...(cookie ? { cookie } : {}),
            body: res.headers['content-type']?.includes('application/json') ? JSON.parse(Buffer.concat(chunks).toString()) : null });
        });
      });
      req.on('error', reject); req.end(JSON.stringify(body));
    });
  }
  assert.deepEqual((await call('access', undefined, local)).body, { kind: 'local', authenticated: true });
  const anonymous = { kind: 'remote', authenticated: false, remoteEnabled: true };
  assert.deepEqual((await call('access')).body, anonymous);
  assert.equal((await call('tasks')).status, 401);
  for (const value of [token, 'wrong']) {
    const response = await call('access/login', { token: value });
    assert.equal(response.status, 404); assert.equal(response.cookie, undefined);
  }
  assert.equal((await call('access/login', { token }, { host, origin: local.origin })).status, 403);
  assert.equal((await call('tasks', undefined, local)).status, 200);
  async function pairingCode() {
    assert.equal((await call('mobile/pairing-qr', { origin }, local)).status, 200);
    const data: unknown = JSON.parse(String(qr.mock.calls.at(-1)?.arguments[0]));
    assert.ok(checkSchema(MobileQr, data));
    return data;
  }
  let data = await pairingCode();
  let key: Buffer = Buffer.from(data.key, 'base64url');
  const start = (op: 'pair' | 'session', bridge: number): MobileStart => ({ protocol: 1, bridge, op, instanceId: data.instanceId, deviceId: data.deviceId, origin,
    clientNonce: randomBytes(32).toString('base64url') });
  async function prove(input: MobileStart, ...args: string[]) {
    const response = await call('mobile/challenge', input);
    assert.ok(checkSchema(MobileChallenge, response.body));
    const { serverNonce, serverProof } = response.body;
    const transcript = mobileTranscript(input, serverNonce);
    assert.equal(serverProof, mobileHmac(key, 'mv/server/1', ...transcript).toString('base64url'));
    return { serverNonce, clientProof: mobileHmac(key, 'mv/client/1', ...transcript, ...args).toString('base64url') };
  }
  manifest(1);
  assert.equal((await call('mobile/challenge', start('pair', 1))).status, 426);
  assert.equal((await call('mobile/challenge', start('pair', 2))).status, 426);
  manifest(2);
  async function pair() {
    const input = start('pair', 2), name = '测试设备';
    assert.equal((await call('mobile/pair', { ...await prove(input, name), name })).status, 200);
    key = mobileHmac(key, 'mv/active/1', input.clientNonce);
  }
  await pair();
  manifest(1);
  assert.equal((await call('mobile/challenge', start('session', 1))).status, 426);
  manifest(2);
  let closed = 0;
  async function login() {
    const ticket = await call('mobile/session', await prove(start('session', 2)));
    assert.equal(ticket.status, 200);
    assert.ok(ticket.cookie?.includes('HttpOnly; SameSite=Strict; Max-Age=43200'));
    const headers = { ...remote, cookie: ticket.cookie!.split(';')[0]! };
    let current: () => boolean = () => false;
    server.prependOnceListener('request', req => {
      const identity = remoteAccess.identify(req);
      assert.ok(identity?.kind === 'device');
      assert.equal(identity.deviceId, data.deviceId);
      assert.equal(remoteAccess.current({ ...identity, generation: identity.generation + 1 }), false);
      current = () => remoteAccess.current(identity);
      remoteAccess.bind(identity, () => { closed++; });
    });
    assert.deepEqual((await call('access', undefined, headers)).body, { kind: 'device', authenticated: true });
    assert.equal(current(), true);
    return { headers, current };
  }
  const { headers: first } = await login();
  assert.equal((await call('access', undefined, { ...first, origin: local.origin })).status, 403);
  assert.deepEqual((await call('access', undefined, { ...first, cookie: `${first.cookie}; ${first.cookie}` })).body, anonymous);
  await t.test('推送偏好只绑定当前登录设备，不接受目标、内容或额外参数', async () => {
    const path = 'device-push';
    const defaults = { enabled: true, channelEnabled: false, status: 'unconfigured' };
    assert.equal((await call(path, { test: true })).status, 401);
    assert.equal((await call(path, { test: true }, { ...first, origin: local.origin })).status, 403);
    for (const body of [{ test: true, deviceId: data.deviceId }, { test: true, text: 'hello' }, { enabled: false, test: true }]) {
      assert.equal((await call(path, body, first)).status, 400);
    }
    assert.deepEqual((await call(path, { test: true }, first)).body, defaults);
    assert.equal((await call(path, { enabled: false }, first)).status, 200);
    assert.deepEqual((await call(path, undefined, first)).body, { ...defaults, enabled: false });
    assert.deepEqual((await call(path, { enabled: true }, first)).body, defaults);
  });
  await t.test('真实设备可读写普通工作会话，不能操作桌面或归档会话', async () => {
    const sessionId = 'device-work';
    const path = `sessions/${sessionId}`;
    assert.ok((await call('sessions', { sessionId, title: '手机会话' }, local)).status < 300);
    const options = (await call(`${path}/model-selection`, undefined, local)).body;
    assert.ok(checkSchema(SessionModelOptionsSchema, options));
    const commandId = 'local-model';
    assert.equal((await call(`${path}/model-selection/model`, {
      commandId, sessionId, revision: options.selection.revision, profileId: 'fixture-anthropic',
    }, local)).status, 200);
    const foreign = await call(`assistant/model-selection/commands/${commandId}`, undefined, local);
    assert.equal(foreign.status, 200);
    assert.ok(checkSchema(SessionModelCommandResultSchema, foreign.body));
    assert.equal(foreign.body.status, 'unknown');
    for (const route of ['assistant/tools', 'assistant/authorizations', 'sessions?workspace=all', 'tasks', 'daily/task-links?ids=a', 'inbox', `${path}/session`]) {
      assert.equal((await call(route, undefined, first)).status, 200, route);
    }
    assert.deepEqual(await call(`assistant/model-selection/commands/${commandId}`, undefined, first), foreign);
    for (const route of ['assistant/proposals', 'terminals', 'mobile/devices', 'authorization-grants', 'model-settings', `${path}/files`]) {
      assert.equal((await call(route, undefined, first)).status, 403, route);
    }
    for (const route of ['sessions', `${path}/archive`, `${path}/model-selection/model`, 'tasks', 'daily/session']) {
      assert.equal((await call(route, {}, first)).status, 403, route);
    }
    const sent = await call(`${path}/turns`, { commandId: 'device-send', assistantSessionId: sessionId, text: '设备消息', contextRefs: [] }, first);
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.match(JSON.stringify((await call(`${path}/session`, undefined, first)).body), /设备消息/u);
    assert.equal((await call(`${path}/archive`, {}, local)).status, 200);
    assert.equal((await call(`${path}/session`, undefined, first)).status, 404);
    assert.doesNotMatch(JSON.stringify((await call('sessions?workspace=all', undefined, first)).body), /device-work/u);
  });
  const { headers: second } = await login(); assert.equal(closed, 1);
  assert.deepEqual((await call('access', undefined, first)).body, anonymous);
  assert.equal((await call('access/logout', {}, second)).status, 200); assert.equal(closed, 2);
  const { headers: third } = await login(); offset += 43_200_000;
  assert.deepEqual((await call('access', undefined, third)).body, anonymous); assert.equal(closed, 3);
  const config = remoteAccess.settings();
  await login(); remoteAccess.configure({ ...config, enabled: false }); assert.equal(closed, 4);
  remoteAccess.configure(config);
  const stale = await login();
  const db = new DatabaseSync(app.paths.databasePath);
  try {
    db.prepare('UPDATE mobile_device SET generation=generation+1 WHERE id=?').run(data.deviceId);
    assert.equal(stale.current(), false); assert.equal(closed, 5);
    db.prepare('UPDATE mobile_device SET generation=generation-1 WHERE id=?').run(data.deviceId);
  } finally { db.close(); }
  assert.equal(stale.current(), false);
  const { headers } = await login();
  await t.test('本机撤销设备后关闭真实事件流并拒绝原票', async () => {
    const stream = openEventStream(port, '/api/events?after=0', headers);
    try {
      assert.equal((await stream.response).status, 200);
      assert.equal((await call(`mobile/devices/${data.deviceId}/revoke`, {}, local)).status, 200);
      await stream.waitForEnd();
      assert.equal((await call('tasks', undefined, headers)).status, 401);
    } finally { stream.close(); }
  });
  assert.equal(closed, 6);
  assert.equal((await call('mobile/challenge', start('session', 2))).status, 401);
  data = await pairingCode();
  key = Buffer.from(data.key, 'base64url');
  await pair();
  await login(); remoteAccess.configure({ ...config, token: 'b'.repeat(32) }); assert.equal(closed, 7);
  assert.equal((await call('mobile/challenge', start('session', 2))).status, 401);
});
