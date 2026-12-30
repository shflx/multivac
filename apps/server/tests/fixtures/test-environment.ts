import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { checkPrivateFile, privateDirectory } from '../../src/host/private-storage.js';
import { join } from 'node:path';
import type { createMultivacApplication } from '../../src/bootstrap/application.js';

/** 在合成环境里建独立凭据根。Windows 不沿用开发目录或共享临时目录的授权。 */
export function privateTestRoot(prefix: string, base = tmpdir()): string {
  if (process.platform !== 'win32') return mkdtempSync(join(base, prefix));
  const root = join(realpathSync.native(base), prefix + randomBytes(8).toString('hex'));
  privateDirectory(root);
  return root;
}

/** NTFS 按 SID 和 DACL 验证，POSIX 还要求文件权限恰好为 0600。 */
export function assertPrivateFile(path: string): void {
  checkPrivateFile(path);
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
}

/** 测试临时目录下的内部数据目录（按需创建，便于在启动应用前写入配置文件）。 */
export function testDataDir(root: string): string {
  const dataDir = join(root, 'data');
  privateDirectory(dataDir);
  return dataDir;
}

/** 测试临时目录下的工作文件根目录，与内部数据目录分根。 */
export function testWorkRoot(root: string): string {
  return join(root, 'work');
}

/** 测试临时目录下的废纸篓：到期的临时目录移到这里，不触碰真实的废纸篓。 */
export function testTrashDir(root: string): string {
  return join(root, 'trash');
}

/**
 * 启动测试应用的环境：内部数据目录、工作文件根目录与废纸篓都在测试临时目录中，
 * 测试不会读写真实的 `~/.multivac/`、`~/Multivac/` 或系统废纸篓。
 */
export function testApplicationEnvironment(root: string): NodeJS.ProcessEnv {
  return {
    MULTIVAC_DATA_DIR: testDataDir(root),
    MULTIVAC_WORK_ROOT: testWorkRoot(root),
    MULTIVAC_TRASH_DIR: testTrashDir(root),
    MULTIVAC_FAKE_ASSISTANT: '1',
  };
}

/** 复用同一数据目录重启前等待租约、推送与 SQLite 释放，finally 可重复等待。 */
export function testApplicationStopper(app: ReturnType<typeof createMultivacApplication>) {
  let stopping: Promise<void> | undefined;
  async function stop() {
    const closed = new Promise<void>(resolve => app.server.close(() => resolve()));
    app.server.closeAllConnections();
    await closed;
    await app.close();
  }
  return () => stopping ??= stop();
}
