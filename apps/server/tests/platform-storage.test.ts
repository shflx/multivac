import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { assertWindowsPath, checkLocalPath, WindowsDataDirectoryError } from '../src/host/paths.js';
import { publishFile, publishFileSync } from '../src/host/durable-files.js';
import { openPrivateOutput, privateDirectory, readPrivateText } from '../src/host/private-storage.js';
import { loadOrCreateRemoteToken, remoteTokenPath } from '../src/storage/remote-access-token.js';
import { DataDirectoryInUseError, lockDataDirectory } from '../src/storage/data-directory-lock.js';

test('同目录发布独占记录只允许一个写入者，替换模式保留完整内容', async t => {
  const root = mkdtempSync(join(tmpdir(), '本机 元数据-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = join(root, '会话.json');
  const prepare = (content: string) => {
    const file = join(root, content + '.tmp');
    writeFileSync(file, content, { flag: 'wx', flush: true, mode: 0o600 });
    return file;
  };
  const writes = ['甲', '乙'].map(text => publishFile(prepare(text), target, 'exclusive'));
  const settled = await Promise.allSettled(writes);
  assert.equal(settled.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(settled.find(result => result.status === 'rejected')?.reason.code, 'EEXIST');
  const first = settled[0]?.status === 'fulfilled' ? '甲' : '乙';
  assert.equal(readFileSync(target, 'utf8'), first);
  await assert.rejects(publishFile(prepare('跨目录'), join(root, '其他', '会话.json'), 'replace'), /同一目录/);
  assert.equal(readFileSync(target, 'utf8'), first);
  await publishFile(prepare('替换'), target, 'replace');
  assert.equal(readFileSync(target, 'utf8'), '替换');
  publishFileSync(prepare('恢复'), target, 'replace');
  assert.equal(readFileSync(target, 'utf8'), '恢复');
  assert.throws(() => publishFileSync(prepare('重复'), target, 'exclusive'), { code: 'EEXIST' });
  assert.equal(readFileSync(target, 'utf8'), '恢复');
});

test('Windows 拒绝盘符相对路径、设备、网络位置、数据流和尾部别名', () => {
  for (const path of ['C:relative', '\\absolute', '\\\\host\\share', '\\\\?\\C:\\raw', 'C:\\file:secret',
    'C:\\con.txt', 'C:\\AUX', 'D:\\dir\\COM².dat', 'C:/dir/Lpt1', 'C:/NUL .txt', 'C:/dir/trailing.', 'C:/space ']) {
    assert.throws(() => assertWindowsPath(path));
    assert.throws(() => assertWindowsPath(path, false));
  }
  assert.doesNotThrow(() => assertWindowsPath('C:\\项目 目录\\控制台.txt'));
  assert.doesNotThrow(() => assertWindowsPath('..\\..\\git', false));
});

test('已有令牌或锁文件为硬链接时拒绝，不改写文件内容或权限', () => {
  const root = mkdtempSync(join(tmpdir(), 'multivac-private-'));
  try {
    const dir = join(root, 'data');
    privateDirectory(dir);
    const path = join(root, 'outside');
    writeFileSync(path, 'f'.repeat(64), { mode: 0o644 });
    const original = statSync(path);
    linkSync(path, remoteTokenPath(dir));
    linkSync(path, join(dir, '.multivac-instance-lock.sqlite'));
    assert.throws(() => loadOrCreateRemoteToken(dir));
    assert.throws(() => lockDataDirectory(dir));
    assert.equal(readFileSync(path, 'utf8'), 'f'.repeat(64));
    assert.equal(statSync(path).mode, original.mode);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('数据目录别名与原目录争用同一实例锁，释放后可再次取得锁', () => {
  const root = mkdtempSync(join(tmpdir(), 'multivac-alias-'));
  try {
    const dir = join(root, 'private');
    const alias = process.platform === 'win32' ? dir.toUpperCase() : join(root, 'alias');
    if (process.platform !== 'win32') symlinkSync(dir, alias);
    const release = lockDataDirectory(dir);
    try { assert.throws(() => lockDataDirectory(alias), DataDirectoryInUseError); }
    finally { release(); }
    lockDataDirectory(alias)();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('私密文件不读取硬链接原件，日志不能借硬链接追加或修改权限', () => {
  const root = mkdtempSync(join(tmpdir(), 'multivac-log-link-'));
  try {
    const dir = join(root, 'private');
    privateDirectory(dir);
    const path = join(root, 'original'), alias = join(dir, 'diagnostics');
    writeFileSync(path, 'preserve', { mode: 0o644 });
    const mode = statSync(path).mode;
    linkSync(path, alias);
    assert.throws(() => readPrivateText(alias));
    assert.throws(() => openPrivateOutput(alias, true));
    assert.equal(statSync(path).mode, mode);
    assert.equal(readFileSync(path, 'utf8'), 'preserve');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Windows 私密目录和文件经过原生 DACL 校验，目录别名不能绕过文件身份', { skip: process.platform !== 'win32' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'multivac-private-'));
  try {
    const dir = join(root, '私有 data');
    privateDirectory(dir);
    const token = loadOrCreateRemoteToken(dir);
    assert.equal(token, loadOrCreateRemoteToken(dir.toUpperCase()));
    symlinkSync(dir, join(root, 'alias'), 'junction');
    assert.throws(() => checkLocalPath(join(root, 'alias', 'new')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Windows 不对自定义数据目录执行默认空目录的权限初始化', { skip: process.platform !== 'win32' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'multivac-test-acl-'));
  try {
    const parent = join(root, '测试账号');
    privateDirectory(parent);
    const icacls = join(process.env.SystemRoot!, 'System32', 'icacls.exe');
    // 仅为临时空目录添加一条可继承的合成 SID 规则，不接触用户配置。
    const sid = 'S-1-5-21-0-0-0-4242';
    execFileSync(icacls, [parent, '/grant', `*${sid}:(OI)(CI)(RX)`], { windowsHide: true });
    const dir = join(parent, '.multivac');
    mkdirSync(dir);
    const rules = () => execFileSync(icacls, [dir], { windowsHide: true });
    const before = rules();
    // 部分兼容层的 icacls 返回成功却不执行授权，先核实子目录确实继承了测试规则。
    assert.ok(before.includes(sid) || before.includes(Buffer.from(sid, 'utf16le')),
      'icacls 未在临时子目录中读到测试 SID，无法验证 Windows 权限保护。');
    for (const initialize of [false, true]) {
      // 意外取得锁时仍要立即关闭，避免清理目录时报文件占用而掩盖断言失败。
      assert.throws(() => lockDataDirectory(dir, initialize)(),
        error => error instanceof WindowsDataDirectoryError && !error.canInitialize);
      assert.deepEqual(rules(), before);
      assert.deepEqual(readdirSync(dir), []);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
