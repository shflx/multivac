import { checkDatabase, privateDirectory } from '../host/private-storage.js';
import { windowsFileOperation } from '../host/paths.js';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class DataDirectoryInUseError extends Error {
  constructor(path: string, cause: unknown) {
    super(`数据目录已被另一个 Multivac 服务占用：${path}。请先停止旧服务。`, { cause });
  }
}

/** 独立于业务库，避免迁移或普通读写释放实例锁。进程异常退出时由操作系统释放锁。 */
export function lockDataDirectory(path: string, initializeEmptyDirectory = false): () => void {
  if (process.platform === 'win32') {
    windowsFileOperation(initializeEmptyDirectory ? 'initialize-empty-data-directory' : 'data-directory', path);
  } else privateDirectory(path);
  const directory = realpathSync.native(path);
  const lockPath = join(directory, '.multivac-instance-lock.sqlite');
  checkDatabase(lockPath);
  const lock = new DatabaseSync(lockPath);
  try {
    lock.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');
  } catch (error) {
    lock.close();
    // SQLite 扩展错误码的低字节为主错误码：SQLITE_BUSY = 5。
    if ((Number((error as { errcode?: number }).errcode) & 0xff) === 5) {
      throw new DataDirectoryInUseError(directory, error);
    }
    throw error;
  }
  // 不删除锁文件：另一个进程可能已经在同一个文件上取得锁。
  return () => lock.close();
}
