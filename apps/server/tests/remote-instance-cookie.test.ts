import assert from 'node:assert/strict';
import test from 'node:test';
import { request } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMultivacApplication } from '../src/bootstrap/application.js';
import { pairDevice, testWebRoot } from './fixtures/device-pair.js';
import { testApplicationEnvironment } from './fixtures/test-environment.js';

test('两个端口共享同一主机 Cookie jar 时，设备换票、退出和轮换仍按实例隔离', async t => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-cookie-instances-'));
  const webRoot = await testWebRoot(root);
  const jar = new Map<string, string>();
  const apps: ReturnType<typeof createMultivacApplication>[] = [];
  t.after(async () => {
    for (const app of apps) {
      await new Promise<void>(resolve => { app.server.close(() => resolve()); app.server.closeAllConnections(); });
      await app.close();
    }
    await rm(root, { recursive: true, force: true });
  });
  async function open(mode: string, token: string) {
    const app = createMultivacApplication({ ...testApplicationEnvironment(join(root, mode)), MULTIVAC_MODE: mode,
      MULTIVAC_REMOTE_ENABLED: '1', MULTIVAC_REMOTE_TOKEN: token }, { webRoot });
    apps.push(app); await app.ready;
    app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
    const address = app.server.address(); assert.ok(address && typeof address !== 'string');
    const { port } = address;
    const phone = await pairDevice(port);
    async function signIn() {
      const { cookie } = await phone.session();
      const [name, value] = cookie.split('=');
      jar.set(name!, value!);
      return name!;
    }
    function http(path = '/api/access', body?: unknown) {
      const host = `100.64.0.8:${port}`;
      return new Promise<{ status: number; kind: string }>((resolve, reject) => {
        const req = request({ hostname: '127.0.0.1', port, path, method: path === '/api/access' ? 'GET' : 'POST', headers: {
          host, origin: `http://${host}`, 'content-type': 'application/json', cookie: [...jar].map(entry => entry.join('=')).join('; '),
        } }, res => {
          for (const cookie of res.headers['set-cookie'] ?? []) {
            assert.match(cookie, /HttpOnly/u); assert.match(cookie, /SameSite=Strict/u); assert.match(cookie, /Max-Age=0/u);
            jar.delete(cookie.split('=')[0]!);
          }
          let data = ''; res.on('data', chunk => { data += String(chunk); });
          res.on('end', () => resolve({ status: res.statusCode!, kind: JSON.parse(data).kind }));
        });
        req.on('error', reject); req.end(JSON.stringify(body));
      });
    }
    return { signIn, http, access: app.remoteAccess };
  }
  const prod = await open('production', 'p'.repeat(32)), dev = await open('development', 'd'.repeat(32));
  assert.equal((await dev.http('/api/access/login', { token: 'p'.repeat(32) })).status, 404);
  assert.equal(jar.size, 0);
  const name = await prod.signIn(), original = jar.get(name);
  assert.equal((await dev.http()).kind, 'remote');
  assert.notEqual(await dev.signIn(), name);
  assert.equal(jar.size, 2);
  assert.equal((await prod.http()).kind, 'device'); assert.equal((await dev.http()).kind, 'device');
  assert.equal((await dev.http('/api/access/logout')).status, 200);
  assert.equal(jar.size, 1); assert.equal(jar.get(name), original);
  assert.equal((await dev.http()).kind, 'remote'); assert.equal((await prod.http()).kind, 'device');
  await dev.signIn();
  dev.access.configure({ ...dev.access.settings(), token: 'r'.repeat(32) });
  assert.equal((await dev.http()).kind, 'remote'); assert.equal((await prod.http()).kind, 'device');
});
