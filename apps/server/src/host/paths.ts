import { execFileSync } from 'node:child_process';
import { win32 } from 'node:path';
import { systemEnvironment, windowsHelper } from './commands.ts';

const device = /^(?:con(?:in\$|out\$)?|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/iu;
export function reservedDevice(name: string): boolean { return device.test(name); }

/** 在 resolve 和 realpath 之前拒绝网络盘、设备名、备用数据流和盘符相对路径。 */
export function assertWindowsPath(path: string, absolute = true): void {
  const drive = /^[a-z]:[\\/]/iu.test(path);
  if (!path || !drive && (absolute || win32.isAbsolute(path) || /^[a-z]:/iu.test(path))) {
    throw new Error('Windows 只支持本地盘符路径。');
  }
  for (const part of (drive ? path.slice(3) : path).split(/[\\/]/u)) {
    if (!part || part === '.' || part === '..') continue;
    if (reservedDevice(part) || /[<>:"|?*]|[. ]$/u.test(part) || [...part].some(char => char.charCodeAt(0) < 32)) {
      throw new Error('Windows 路径包含保留名称、备用数据流或无效字符。');
    }
  }
}

export class WindowsDataDirectoryError extends Error {
  readonly canInitialize: boolean;
  constructor(canInitialize: boolean) {
    super(canInitialize ? '默认数据目录为空，继承了其他帐户的读取权限。请从桌面确认初始化。'
      : '请核对 Windows 数据目录所有者与权限，或设置 MULTIVAC_DATA_DIR 指向新的专用目录。');
    this.canInitialize = canInitialize;
  }
}

export function windowsFileOperation(mode: 'path' | 'private-directory' | 'private-file' | 'recycle'
  | 'data-directory' | 'initialize-empty-data-directory', path: string): void {
  assertWindowsPath(path);
  try {
    execFileSync(windowsHelper, [mode], {
      input: JSON.stringify({ path }) + '\n', env: systemEnvironment(), timeout: mode === 'recycle' ? 60_000 : 10_000,
      stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true,
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new Error('Windows 本机助手缺失，请检查安装。');
    if (code === 'ETIMEDOUT') throw new Error('Windows 本机助手超时，请先核对原操作结果。');
    if (mode === 'data-directory' || mode === 'initialize-empty-data-directory') {
      throw new WindowsDataDirectoryError(mode === 'data-directory' && (error as { status?: number }).status === 19);
    }
    throw new Error(mode === 'path' ? '需要本地 NTFS 普通路径，不能包含链接、短名或云占位文件。'
      : mode === 'recycle' ? '无法确认系统回收站操作，未尝试永久删除。' : '无法确认私密目录所有者或 Windows 访问权限。');
  }
}

export function checkLocalPath(path: string): void {
  if (process.platform === 'win32') windowsFileOperation('path', path);
}

/** 同一目录的条目分批核对，避免为每个文件创建一个进程。 */
export function checkSnapshotPaths(paths: string[]): void {
  if (process.platform !== 'win32') return;
  for (const path of paths) assertWindowsPath(path);
  for (let i = 0; i < paths.length; i += 128) {
    try {
      execFileSync(windowsHelper, ['snapshot'], { env: systemEnvironment(), windowsHide: true, timeout: 15_000,
        input: JSON.stringify({ read: paths.slice(i, i + 128) }) + '\n', stdio: ['pipe', 'ignore', 'pipe'] });
    } catch { throw new Error('无法确认 Windows 快照文件身份。'); }
  }
}
