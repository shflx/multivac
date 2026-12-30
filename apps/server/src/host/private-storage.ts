import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { windowsFileOperation } from './paths.js';

/** 私密目录必须属于当前用户。已有目录权限异常时禁止在其中发布文件。 */
export function privateDirectory(path: string): void {
  if (process.platform === 'win32') return windowsFileOperation('private-directory', path);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(realpathSync.native(path));
  if (!info.isDirectory() || process.getuid?.() !== info.uid || (info.mode & 0o022)) {
    throw new Error('私密目录必须由当前用户所有，且其他用户无写权限。');
  }
}

/**
 * 按层核对私密子目录，不接受指向其他位置的链接。只读检查缺失时不补建。
 * Windows 由本机助手验证所有者、继承权限和路径，不能用 POSIX 权限位判断。
 */
export function privateSubdirectory(path: string, create: boolean, mode?: number): boolean {
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (!existing && !create) return false;
  if (existing && !existing.isDirectory()) throw new Error('需要真实的私密子目录。');
  privateDirectory(path);
  if (mode !== undefined && process.platform !== 'win32' && (lstatSync(path).mode & 0o777) !== mode) {
    throw new Error('私密子目录权限无效。');
  }
  return true;
}

export function checkPrivateFile(path: string, descriptor?: number): void {
  const info = lstatSync(path, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || (process.getuid && info.uid !== BigInt(process.getuid()))) {
    throw new Error('私密文件必须是当前用户的独立普通文件。');
  }
  if (process.platform === 'win32') windowsFileOperation('private-file', path);
  if (descriptor !== undefined) {
    const file = fstatSync(descriptor, { bigint: true });
    if (file.ino !== info.ino || file.dev !== info.dev || file.nlink !== 1n) throw new Error('私密文件目标已变化。');
  }
}

/** 只在句柄与入口匹配后读取。拒绝权限被放宽的凭据，不沿链接尝试修补。 */
export function readPrivateFile(path: string, options: { maxBytes?: number; mode?: number } = {}): Buffer {
  checkPrivateFile(path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    checkPrivateFile(path, fd);
    const stat = fstatSync(fd);
    if (process.platform !== 'win32') {
      if (stat.mode & 0o077) throw new Error('私密文件权限过宽。');
      if (options.mode !== undefined && (stat.mode & 0o777) !== options.mode) throw new Error('私密文件权限无效。');
    }
    if (options.maxBytes !== undefined && stat.size > options.maxBytes) throw new Error('私密文件超过大小限制。');
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

export function readPrivateText(path: string): string {
  return readPrivateFile(path).toString('utf8');
}

/** 私密日志允许追加，凭据只能独占创建临时文件，不能在核对句柄前截断。 */
export function openPrivateOutput(path: string, append = false): number {
  if (append) {
    try { checkPrivateFile(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  const fd = openSync(path, constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK |
    (append ? constants.O_APPEND : constants.O_EXCL), 0o600);
  try {
    checkPrivateFile(path, fd);
    if (process.platform !== 'win32') fchmodSync(fd, 0o600);
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}

/** SQLite 自行管理文件句柄。在受保护目录内检查现有入口，不跟随链接。 */
export function checkDatabase(path: string): void {
  for (const suffix of ['', '-shm', '-wal', '-journal']) {
    try { checkPrivateFile(path + suffix); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}
