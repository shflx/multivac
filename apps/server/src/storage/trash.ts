import { windowsFileOperation } from '../host/paths.js';
import { existsSync, fsyncSync, lstatSync, realpathSync, closeSync, cpSync, mkdirSync, openSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { Trash } from '../modules/sessions/trash.js';

export type { Trash };

/** 占位名最多尝试的次数；正常情况下远用不到。 */
const MAX_NAME_ATTEMPTS = 10_000;

function candidateName(name: string, attempt: number): string {
  return attempt === 1 ? name : `${name}-${attempt}`;
}

function isExists(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'EEXIST';
}

/**
 * 把目录移到已占好的空占位目录上：同一文件系统内直接改名（POSIX 的 rename 只会替换空目录，
 * 占位期间有人写入时失败而不是覆盖）；跨设备时复制后删除原目录，复制失败则清掉不完整的副本。
 */
function moveOntoPlaceholder(source: string, placeholder: string): void {
  try {
    renameSync(source, placeholder);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
  }
  try {
    cpSync(source, placeholder, {
      recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true, preserveTimestamps: true,
    });
  } catch (error) {
    rmSync(placeholder, { recursive: true, force: true });
    throw error;
  }
  rmSync(source, { recursive: true, force: true });
}

/**
 * 以一个普通目录作为废纸篓：macOS 的 `~/.Trash`，以及测试注入的临时目录。
 * 目录移入后保持原名，重名时追加后缀。
 */
export class DirectoryTrash implements Trash {
  constructor(private readonly directory: string) {
    if (!isAbsolute(directory)) throw new Error(`废纸篓必须是绝对路径：${directory}`);
  }

  moveToTrash(path: string): string {
    mkdirSync(this.directory, { recursive: true });
    const name = basename(path);
    for (let attempt = 1; attempt <= MAX_NAME_ATTEMPTS; attempt += 1) {
      const target = join(this.directory, candidateName(name, attempt));
      // Windows 不允许用目录覆盖空目录，直接交给同卷改名的独占语义裁决。
      if (process.platform === 'win32') {
        try { renameSync(path, target); return target; }
        catch (error) { if (existsSync(target)) continue; throw error; }
      }
      try {
        mkdirSync(target);
      } catch (error) {
        if (isExists(error)) continue;
        throw error;
      }
      try {
        moveOntoPlaceholder(path, target);
      } catch (error) {
        try { rmdirSync(target); } catch { /* 占位已被占用或已删除：保持原样，不覆盖。 */ }
        throw error;
      }
      return target;
    }
    throw new Error(`废纸篓中没有可用的名字：${name}`);
  }
}

/** trashinfo 中的路径按 URL 规则编码，保留分隔符。 */
function encodeTrashPath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

/** trashinfo 中的删除时间：本地时间 `YYYY-MM-DDThh:mm:ss`。 */
function localDeletionDate(at: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
}

/**
 * freedesktop.org（XDG）规范的废纸篓：`$XDG_DATA_HOME/Trash`（缺省 `~/.local/share/Trash`），
 * 目录移到 `files/<名字>`，并在 `info/<名字>.trashinfo` 中记下原路径与删除时间，文件管理器可以据此还原。
 * 按规范先以独占方式创建 trashinfo 占住名字，再移动目录；失败时删除 trashinfo。
 */
export class XdgTrash implements Trash {
  constructor(private readonly root: string, private readonly now: () => Date = () => new Date()) {
    if (!isAbsolute(root)) throw new Error(`废纸篓必须是绝对路径：${root}`);
  }

  moveToTrash(path: string): string {
    const filesDir = join(this.root, 'files');
    const infoDir = join(this.root, 'info');
    if (!isAbsolute(path) || path === dirname(path) || !lstatSync(path).isDirectory()) throw new Error('只能回收本地普通目录。');
    for (const directory of [this.root, filesDir, infoDir]) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const stat = lstatSync(directory);
      if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) ||
        realpathSync(directory) !== resolve(directory)) throw new Error('无法确认 XDG 回收站的目录归属或权限。');
    }
    if (lstatSync(path).dev !== lstatSync(filesDir).dev) throw new Error('回收站与原件不在同一文件系统，已保留原件。');
    const name = basename(path);
    for (let attempt = 1; attempt <= MAX_NAME_ATTEMPTS; attempt += 1) {
      const candidate = candidateName(name, attempt);
      const infoPath = join(infoDir, `${candidate}.trashinfo`);
      let descriptor: number;
      try {
        descriptor = openSync(infoPath, 'wx', 0o600);
      } catch (error) {
        if (isExists(error)) continue;
        throw error;
      }
      const target = join(filesDir, candidate);
      try {
        writeFileSync(descriptor, `[Trash Info]\nPath=${encodeTrashPath(path)}\nDeletionDate=${localDeletionDate(this.now())}\n`);
        fsyncSync(descriptor);
      } catch (error) {
        closeSync(descriptor);
        unlinkSync(infoPath);
        throw error;
      }
      closeSync(descriptor);
      try {
        mkdirSync(target);
      } catch (error) {
        unlinkSync(infoPath);
        // files/ 中已有同名条目（没有对应的 trashinfo）：换下一个名字。
        if (isExists(error)) continue;
        throw error;
      }
      try {
        renameSync(path, target);
      } catch (error) {
        try { rmdirSync(target); } catch { /* 保持原样，不覆盖。 */ }
        unlinkSync(infoPath);
        throw error;
      }
      return target;
    }
    throw new Error(`废纸篓中没有可用的名字：${name}`);
  }
}

/** 当前平台没有可用的废纸篓：到期的临时目录保持不动，下次检查时重试。 */
export class UnavailableTrash implements Trash {
  constructor(private readonly reason: string) {}

  moveToTrash(): string {
    throw new Error(this.reason);
  }
}

export class WindowsTrash implements Trash {
  moveToTrash(path: string): string {
    windowsFileOperation('recycle', path);
    // 系统不公开回收站内的物理路径，保存用户可识别的位置。
    return `系统回收站（${basename(path)}）`;
  }
}

/** 只在真正回收时访问文件系统。系统接口不可用时保留原目录。 */
export function systemTrash(input: { platform: NodeJS.Platform; homeDir: string; xdgDataHome?: string | undefined }): Trash {
  if (input.platform === 'darwin') return new DirectoryTrash(join(input.homeDir, '.Trash'));
  if (input.platform === 'win32') return new WindowsTrash();
  if (input.platform !== 'linux') return new UnavailableTrash('当前系统没有受支持的回收站。');
  const dataHome = input.xdgDataHome && isAbsolute(input.xdgDataHome)
    ? input.xdgDataHome
    : join(input.homeDir, '.local', 'share');
  return new XdgTrash(join(dataHome, 'Trash'));
}
