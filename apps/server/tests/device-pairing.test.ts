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
import { MobileChallenge, MobileQr, type MobileStart } from '@multivac/contracts';
import { mobileTranscript } from '../src/application/mobile-access-service.js';
import { createMultivacApplication } from '../src/bootstrap/application.js';
import { checkSchema } from '../src/modules/validation.js';
import { mobileHmac } from '../src/storage/mobile-epoch.js';
import { testApplicationEnvironment } from './fixtures/test-environment.js';

test('仅 bridge 2 持钥设备可签票，公开身份无内部凭据，重签、注销、到期、暂停和轮换同步撤销', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mv-device-pairing-'));
  const token = randomBytes(32).toString('hex');
  const manifest = (bridge: number) => writeFileSync(join(root, 'mobile-manifest.json'),
    JSON.stringify({ protocol: 1, minBridge: bridge, maxBridge: bridge, webBuild: 'pairing' }));
  const qr = t.mock.method(QRCode, 'toBuffer');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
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
  for (const path of ['assistant/tools', 'assistant/authorizations', 'sessions?workspace=all', 'tasks', 'daily/task-links?ids=a', 'inbox', 'assistant/proposals', 'terminals', 'mobile/devices', 'authorization-grants', 'model-settings']) {
    assert.equal((await call(path, undefined, first)).status, 403, path);
  }
  for (const path of ['assistant/turns', 'tasks/a/control', 'daily/convert', 'inbox/a/decision', 'sessions/work/images']) {
    assert.equal((await call(path, {}, first)).status, 403, path);
  }
  const { headers: second } = await login(); assert.equal(closed, 1);
  assert.deepEqual((await call('access', undefined, first)).body, anonymous);
  assert.equal((await call('access/logout', {}, second)).status, 200); assert.equal(closed, 2);
  const { headers: third } = await login(); now += 43_200_000;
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
  await login();
  assert.equal((await call(`mobile/devices/${data.deviceId}/revoke`, {}, local)).status, 200);
  assert.equal(closed, 6);
  assert.equal((await call('mobile/challenge', start('session', 2))).status, 401);
  data = await pairingCode();
  key = Buffer.from(data.key, 'base64url');
  await pair();
  await login(); remoteAccess.configure({ ...config, token: 'b'.repeat(32) }); assert.equal(closed, 7);
  assert.equal((await call('mobile/challenge', start('session', 2))).status, 401);
});
