import assert from 'node:assert/strict';
import { writeUninstallManifest } from './scripts/uninstall-manifest.mjs';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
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
  const env = serviceEnvironment({ MULTIVAC_MODE: 'development', PATH: '.:/existing', NODE_OPTIONS: '--help' }, '/home', '/bundle/bin/node', false, 'linux');
  assert.equal(env.MULTIVAC_MODE, 'production');
  assert.equal(env.MULTIVAC_REMOTE_ENABLED, undefined);
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal(env.PATH.split(':')[0], '/bundle/bin');
  assert.ok(!env.PATH.split(':').includes('.'));
  assert.equal(serviceEnvironment({}, '/home', '/bundle/bin/node', true).MULTIVAC_REMOTE_ENABLED, '1');
});

test('等待真实子进程退出；时限内未退出时不强杀、不报告已停', async () => {
  const home = mkdtempSync(join(tmpdir(), '桌面 服务-'));
  const entry = join(home, 'fixture.mjs');
  writeFileSync(entry, `process.on('disconnect', () => setTimeout(() => process.exit(0), 500));
process.send({...${JSON.stringify(ready)}, pid: process.pid}); setInterval(() => {}, 1000);`);
  const service = launchService({ node: process.execPath, entry, home, environment: {} });
  try {
    assert.equal((await service.ready).origin, 'http://127.0.0.1:4317');
    assert.equal(await service.stop(10), null);
    assert.equal(service.running, true);
    assert.deepEqual(await service.stop(), { code: 0, signal: null });
    assert.deepEqual(await service.exited, { code: 0, signal: null });
    assert.deepEqual(await service.stop(), { code: 0, signal: null });
    assert.equal(service.running, false);
  } finally { await service.stop(); rmSync(home, { recursive: true, force: true }); }
});

test('Windows 桌面使用随包 node.exe，合并 Path 并剔除相对路径、网络路径与预加载参数', () => {
  const env = serviceEnvironment({ Path: '.;D:\\Git\\cmd;C:tmp;\\\\server\\share', PATH: 'D:\\Code',
    SystemRoot: 'C:\\Windows', Node_Options: '--help', node_path: 'D:\\unknown', Electron_Run_As_Node: '1',
    multivac_mode: 'development', multivac_remote_enabled: '0' }, 'C:\\Users\\示例', 'D:\\程序 包\\node.exe', true, 'win32');
  assert.deepEqual(env, {
    PATH: 'D:\\程序 包;D:\\Git\\cmd;D:\\Code;C:\\Windows\\System32;C:\\Windows',
    SystemRoot: 'C:\\Windows', MULTIVAC_MODE: 'production', MULTIVAC_REMOTE_ENABLED: '1',
  });
});

test('Windows 打包服务从随包运行时推导安装目录，忽略大小写不同的外部覆盖', () => {
  const env = serviceEnvironment({ multivac_install_dir: 'E:\\伪造' }, 'C:\\Users\\示例',
    'D:\\程序 包\\resources\\runtime\\bin\\node.exe', false, 'win32');
  assert.equal(env.MULTIVAC_INSTALL_DIR, 'D:\\程序 包');
  assert.equal(env.multivac_install_dir, undefined);
});

test('Windows 卸载清单仅记录构建目录中的原始文件和目录边界', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'multivac-manifest-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const folder = join(dir, 'win-unpacked', '测试 文件');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'app.bin'), 'app');
  writeFileSync(join(dir, 'personal.txt'), 'private');
  const installer = readFileSync(new URL('./scripts/installer.nsh', import.meta.url), 'utf8');
  const manifest = join(dir, 'manifest');
  await writeUninstallManifest(join(dir, 'win-unpacked'), manifest);
  const hash = createHash('sha256').update('app').digest('hex');
  assert.equal(readFileSync(manifest, 'utf16le'), `+测试 文件\r\n${hash}app.bin\r\n-\r\n!\r\n`);
  assert.match(installer, /!macro customRemoveFiles/);
  assert.doesNotMatch(installer, /RMDir\s+\/r\b/iu);
});

test('空数据目录仅在明确确认后才传入初始化参数，启动错误不透传服务详情', async t => {
  const home = mkdtempSync(join(tmpdir(), 'desktop-data-acl-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const entry = join(home, 'fixture.mjs');
  writeFileSync(entry, `
    const initialized = process.argv.includes('--initialize-empty-data-directory');
    const code = initialized ? 'DATA_DIR_PERMISSIONS' : 'DATA_DIR_EMPTY_INHERITED';
    process.send({ type: 'multivac.startup-error', code, message: 'private-detail' }, () => process.disconnect());
  `);
  for (const [options, code] of [[{}, 'DATA_DIR_EMPTY_INHERITED'], [{ initializeEmptyDirectory: true }, 'DATA_DIR_PERMISSIONS']]) {
    const service = launchService({ node: process.execPath, entry, home, environment: {}, ...options });
    try {
      await assert.rejects(service.ready, error => error.code === code && !error.message.includes('private-detail'));
    } finally { await service.stop(); }
  }
});

test('启动文件不存在时及时返回错误，停止请求不会挂起', async () => {
  const home = mkdtempSync(join(tmpdir(), 'desktop-unavailable-'));
  try {
    const service = launchService({ node: join(home, 'missing'), entry: 'fixture.mjs', home, environment: {} });
    await assert.rejects(service.ready, /无法启动或控制/);
    assert.notEqual(await service.stop(), null);
    assert.equal(service.running, false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
