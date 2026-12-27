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
export function readPrivateText(path: string): string {
  checkPrivateFile(path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    checkPrivateFile(path, fd);
    if (process.platform !== 'win32' && (fstatSync(fd).mode & 0o077)) throw new Error('私密文件权限过宽。');
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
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
