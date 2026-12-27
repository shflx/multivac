import { constants, type BigIntStats } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { checkSnapshotPaths } from '../host/paths.js';

const MAX_ENTRIES = 10_000;
const MAX_BYTES = 64 * 1024 * 1024;
type Entry = { path: string; stat: BigIntStats };

function unchanged(saved: BigIntStats, current: BigIntStats) {
  if (saved.dev !== current.dev || saved.ino !== current.ino || saved.size !== current.size ||
    saved.ctimeNs !== current.ctimeNs || saved.mtimeNs !== current.mtimeNs || saved.nlink !== current.nlink ||
    saved.mode !== current.mode) throw new Error('快照来源在准备期间发生变化，请重试。');
}

/** 先完整核对范围和预算，再按清单复制，避免第二次递归时纳入未核对的条目。 */
export async function planSnapshot(source: string, signal: AbortSignal) {
  const entries: Entry[] = [{ path: source, stat: await lstat(source, { bigint: true }) }];
  let bytes = 0n;
  for (const directory of entries) {
    signal.throwIfAborted();
    if (!directory.stat.isDirectory()) continue;
    if (await realpath(directory.path) !== directory.path) throw new Error('快照来源目录已变化。');
    const children = await readdir(directory.path);
    if (entries.length - 1 + children.length > MAX_ENTRIES) throw new Error('非 Git 项目快照超过目录条目预算。');
    const paths = children.map(name => join(directory.path, name));
    checkSnapshotPaths(paths);
    for (const path of paths) {
      signal.throwIfAborted();
      const stat = await lstat(path, { bigint: true });
      if (stat.isSymbolicLink()) throw new Error('非 Git 任务快照包含符号链接，请先明确资料范围。');
      if (stat.isFile()) {
        if (stat.nlink !== 1n) throw new Error('非 Git 任务快照不接受硬链接原件。');
        bytes += stat.size;
        if (bytes > MAX_BYTES) throw new Error('非 Git 项目快照超过文件预算。');
      } else if (!stat.isDirectory()) throw new Error('非 Git 项目快照包含非普通文件。');
      entries.push({ path, stat });
    }
  }
  return async (target: string) => {
    const buffer = Buffer.alloc(64 * 1024);
    for (const { path, stat } of entries) {
      signal.throwIfAborted();
      const destination = join(target, relative(source, path));
      unchanged(stat, await lstat(path, { bigint: true }));
      if (stat.isDirectory()) {
        await mkdir(destination, { mode: 0o700 });
        continue;
      }
      const input = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        unchanged(stat, await input.stat({ bigint: true }));
        const output = await open(destination, 'wx', Number(stat.mode & 0o100n) ? 0o700 : 0o600);
        try {
          let remaining = Number(stat.size);
          while (remaining) {
            signal.throwIfAborted();
            const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, remaining), null);
            if (!bytesRead) throw new Error('快照来源未完整读取。');
            await output.writeFile(buffer.subarray(0, bytesRead), { signal });
            remaining -= bytesRead;
          }
          unchanged(stat, await input.stat({ bigint: true }));
        } finally { await output.close(); }
      } finally { await input.close(); }
    }
    for (const { path, stat } of entries) if (stat.isDirectory()) unchanged(stat, await lstat(path, { bigint: true }));
  };
}
