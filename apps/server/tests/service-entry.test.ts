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

function launch(root: string, port: number, dataDir?: string) {
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../src/main.ts', import.meta.url))], {
    env: { ...testApplicationEnvironment(root), PI_CODING_AGENT_DIR: join(root, 'pi'), MULTIVAC_PORT: String(port),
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
    try { child.kill(signal); return await exited; } finally { clearTimeout(timeout); }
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
    const alias = join(root, 'alias'); symlinkSync(join(root, 'first/data'), alias, 'dir');
    const rejected = start(join(root, 'alias-process'), secondary.port, alias);
    assert.deepEqual(await rejected.reply(), { type: 'multivac.startup-error', code: 'DATA_DIR_IN_USE' });
    assert.deepEqual(await rejected.exited, [1, null]);
    assert.equal(existsSync(join(root, 'alias-process/work')), false);
    const other = start(join(root, 'other'), secondary.port);
    const otherReady = await other.reply();
    assert.equal(otherReady.type, 'multivac.ready');
    assert.notEqual(otherReady.instanceId, ready.instanceId);
    const collision = start(join(root, 'port-conflict'), busy.port);
    assert.deepEqual(await collision.reply(), { type: 'multivac.startup-error', code: 'EADDRINUSE' });
    assert.deepEqual(await collision.exited, [1, null]);
    assert.deepEqual(await other.stop(), [0, null]);
    const restarted = start(join(root, 'other'), secondary.port);
    assert.equal((await restarted.reply()).instanceId, otherReady.instanceId);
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
