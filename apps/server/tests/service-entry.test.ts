import { HOST_CAPABILITIES, HostCapabilitiesSchema } from '@multivac/contracts';
import { Check } from 'typebox/value';
import { sessionEnvironment } from '../src/host/commands.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { testApplicationEnvironment } from './fixtures/test-environment.js';

async function reservePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { port: address.port, release: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

function launch(root: string, port: number, dataDir?: string, missingPty = false) {
  const child = spawn(process.execPath, ['--import', 'tsx',
    ...(missingPty ? ['--import', new URL('./fixtures/missing-pty.mjs', import.meta.url).href] : []),
    fileURLToPath(new URL('../src/main.ts', import.meta.url))], {
    env: { ...sessionEnvironment(), ...testApplicationEnvironment(root), HOME: root, PI_OFFLINE: '1',
      ...(process.platform === 'win32' ? { USERPROFILE: root, MULTIVAC_GIT_ROOT: process.env.MULTIVAC_GIT_ROOT } : {}),
      PI_CODING_AGENT_DIR: join(root, 'pi'), MULTIVAC_PORT: String(port), MULTIVAC_REMOTE_ENABLED: '0',
      ...(dataDir ? { MULTIVAC_DATA_DIR: dataDir } : {}) },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  const exited = once(child, 'exit');
  const reply = async () => {
    const result = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(45_000) }).then(([message]) => ({ message })),
      exited.then(() => ({ message: null })),
    ]);
    assert.ok(result.message, stderr);
    return result.message;
  };
  return { child, exited, reply, async stop(signal: NodeJS.Signals = 'SIGTERM') {
    const timeout = setTimeout(() => child.kill('SIGKILL'), 10_000);
    try {
      if (child.connected && signal === 'SIGTERM') child.disconnect();
      else if (child.exitCode === null && !child.signalCode) child.kill(signal);
      return await exited;
    } finally { clearTimeout(timeout); }
  } };
}

test('真实服务入口独占真实数据目录、区分端口冲突并可再次启动', { timeout: 150_000 }, async () => {
  const base = resolve('.tmp'); mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, 'service-entry-'));
  const reservations = await Promise.all([reservePort(), reservePort(), reservePort()]);
  const [primary, secondary, busy] = reservations as [Awaited<ReturnType<typeof reservePort>>, Awaited<ReturnType<typeof reservePort>>, Awaited<ReturnType<typeof reservePort>>];
  const processes: ReturnType<typeof launch>[] = [];
  const start = (...args: Parameters<typeof launch>) => { const service = launch(...args); processes.push(service); return service; };
  try {
    await Promise.all([primary.release(), secondary.release()]);
    const first = start(join(root, 'first'), primary.port);
    const ready = await first.reply();
    assert.deepEqual(ready, { type: 'multivac.ready', address: { address: '127.0.0.1', family: 'IPv4', port: primary.port },
      instanceId: ready.instanceId, pid: first.child.pid });
    assert.match(ready.instanceId, /^[0-9a-f]{24}$/u);
    assert.ok(existsSync(join(root, 'first/data/multivac.sqlite')));
    const alias = process.platform === 'win32' ? join(root, 'FIRST', 'DATA') : join(root, 'alias');
    if (process.platform !== 'win32') symlinkSync(join(root, 'first/data'), alias, 'dir');
    const rejected = start(join(root, 'alias-process'), secondary.port, alias);
    assert.deepEqual(await rejected.reply(), { type: 'multivac.startup-error', code: 'DATA_DIR_IN_USE' });
    assert.deepEqual(await rejected.exited, [1, null]);
    assert.equal(existsSync(join(root, 'alias-process/work')), false);
    const other = start(join(root, '中文 工作目录'), secondary.port, undefined, true);
    const otherReady = await other.reply();
    const baseUrl = `http://127.0.0.1:${secondary.port}`;
    const settings = baseUrl + '/api/host/capabilities';
    const probe = await fetch(settings);
    assert.equal(probe.status, 200);
    assert.equal(probe.headers.get('cache-control'), 'no-store');
    const capabilities = await probe.json();
    assert.ok(Check(HostCapabilitiesSchema, capabilities));
    assert.deepEqual(capabilities.capabilities.map(item => item.id), HOST_CAPABILITIES);
    assert.match(capabilities.capabilities.find(item => item.id === 'terminal')!.reason!, /node-pty/);
    assert.ok(!JSON.stringify(capabilities).includes(root));
    assert.equal((await fetch(settings, { headers: { origin: 'https://remote.invalid' } })).status, 403);
    assert.equal((await fetch(settings, { method: 'POST' })).status, 405);
    // 桌面端缺少终端绑定时，日常页仍能加载未归入列表，终端接口继续拒绝访问。
    const headers = { origin: baseUrl, 'content-type': 'application/json' };
    const unassigned = await fetch(baseUrl + '/api/daily/unassigned', { method: 'POST', headers,
      body: JSON.stringify({ zone: 'Asia/Shanghai', reads: [], offset: 0, limit: 20 }) });
    assert.equal(unassigned.status, 200);
    assert.deepEqual(await unassigned.json(), { items: [], total: 0, nextOffset: null, targets: [] });
    assert.equal((await fetch(baseUrl + '/api/terminals', { headers })).status, 403);
    const page = baseUrl + '/api/assistant/page-state';
    const before = await (await fetch(page)).json();
    const draft = '重启后保留中文草稿 📝';
    const saved = await fetch(page, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...before, draft }) });
    assert.equal(saved.status, 200);
    assert.equal(otherReady.type, 'multivac.ready');
    assert.notEqual(otherReady.instanceId, ready.instanceId);
    const collision = start(join(root, 'port-conflict'), busy.port);
    assert.deepEqual(await collision.reply(), { type: 'multivac.startup-error', code: 'EADDRINUSE' });
    assert.deepEqual(await collision.exited, [1, null]);
    assert.deepEqual(await other.stop(), [0, null]);
    const restarted = start(join(root, '中文 工作目录'), secondary.port);
    assert.equal((await restarted.reply()).instanceId, otherReady.instanceId);
    assert.equal((await (await fetch(page)).json()).draft, draft);
    assert.deepEqual(await first.stop('SIGKILL'), [null, 'SIGKILL']);
    const afterCrash = start(join(root, 'first'), primary.port);
    assert.equal((await afterCrash.reply()).instanceId, ready.instanceId);
    afterCrash.child.disconnect();
    assert.deepEqual(await afterCrash.exited, [0, null]);
  } finally {
    await Promise.all(processes.map(service => service.stop()));
    await busy.release();
    rmSync(root, { recursive: true, force: true });
  }
});
