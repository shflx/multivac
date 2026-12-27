import { execFileSync } from 'node:child_process';
import { closeSync, fsyncSync, linkSync, openSync, renameSync } from 'node:fs';
import { link, open, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { systemEnvironment, windowsHelper } from './commands.js';
import { assertWindowsPath } from './paths.js';

type PublishMode = 'exclusive' | 'replace';

/** 调用方先同步临时文件。Windows 不能用目录句柄执行 POSIX fsync，改用同卷写穿透移动。 */
function publishWindowsFile(temporary: string, target: string, mode: PublishMode): void {
  assertWindowsPath(temporary);
  assertWindowsPath(target);
  try {
    execFileSync(windowsHelper, [`publish-${mode}`], {
      input: JSON.stringify({ path: temporary, target }) + '\n', env: systemEnvironment(),
      stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true, timeout: 15_000,
    });
  } catch (error) {
    if (mode === 'exclusive' && (error as { status?: number }).status === 17) {
      throw Object.assign(new Error('目标文件已存在。'), { code: 'EEXIST' });
    }
    throw new Error('无法确认 Windows 文件发布结果，请核对原记录。');
  }
}

export async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

export function syncDirectorySync(directory: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(directory, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** 独占发布在 POSIX 保留临时硬链接，调用方负责在 finally 中清理临时入口。 */
export async function publishFile(temporary: string, target: string, mode: PublishMode): Promise<void> {
  if (dirname(temporary) !== dirname(target)) throw new Error('临时文件必须与目标位于同一目录。');
  if (process.platform === 'win32') return publishWindowsFile(temporary, target, mode);
  if (mode === 'exclusive') await link(temporary, target);
  else await rename(temporary, target);
  await syncDirectory(dirname(target));
}

export function publishFileSync(temporary: string, target: string, mode: PublishMode): void {
  if (dirname(temporary) !== dirname(target)) throw new Error('临时文件必须与目标位于同一目录。');
  if (process.platform === 'win32') return publishWindowsFile(temporary, target, mode);
  if (mode === 'exclusive') linkSync(temporary, target);
  else renameSync(temporary, target);
  syncDirectorySync(dirname(target));
}
