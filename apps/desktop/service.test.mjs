import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { launchService, localServiceOrigin, serviceEnvironment } from './service.mjs';

const ready = { type: 'multivac.ready', instanceId: 'a'.repeat(24), pid: 24,
  address: { address: '0.0.0.0', family: 'IPv4', port: 4317 } };

test('只使用本次服务的就绪回执，通配地址映射到回环地址', () => {
  assert.equal(localServiceOrigin(ready, 24), 'http://127.0.0.1:4317');
  assert.equal(localServiceOrigin(ready, 25), null);
  assert.equal(localServiceOrigin({ ...ready, address: { ...ready.address, address: '192.168.1.2' } }, 24), null);
  assert.equal(localServiceOrigin({ ...ready, address: { ...ready.address, port: 0 } }, 24), null);
  assert.equal(localServiceOrigin({ ...ready, address: { ...ready.address, address: '::', family: 'IPv6' } }, 24), 'http://[::1]:4317');
});

test('生产模式、随包 Node 路径和显式远程选项', () => {
  const env = serviceEnvironment({ MULTIVAC_MODE: 'development', PATH: '.:/existing', NODE_OPTIONS: '--help' }, '/home', '/bundle/bin/node', false);
  assert.equal(env.MULTIVAC_MODE, 'production');
  assert.equal(env.MULTIVAC_REMOTE_ENABLED, undefined);
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal(env.PATH.split(':')[0], '/bundle/bin');
  assert.ok(!env.PATH.split(':').includes('.'));
  assert.equal(serviceEnvironment({}, '/home', '/bundle/bin/node', true).MULTIVAC_REMOTE_ENABLED, '1');
});

test('等待真实子进程退出；时限内未退出时不强杀、不报告已停', async () => {
  const base = resolve('../../.tmp'); mkdirSync(base, { recursive: true });
  const home = mkdtempSync(join(base, 'desktop-service-'));
  const entry = join(home, 'fixture.mjs');
  writeFileSync(entry, `process.on('SIGTERM', () => setTimeout(() => process.exit(0), 500));
process.send({...${JSON.stringify(ready)}, pid: process.pid}); setInterval(() => {}, 1000);`);
  const service = launchService({ node: process.execPath, entry, home, environment: {} });
  try {
    assert.equal((await service.ready).origin, 'http://127.0.0.1:4317');
    assert.equal(await service.stop(10), null);
    assert.equal(service.running, true);
    assert.deepEqual(await service.exited, { code: 0, signal: null });
    assert.equal(service.running, false);
  } finally { await service.stop(); rmSync(home, { recursive: true, force: true }); }
});
