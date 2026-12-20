import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Check } from 'typebox/value';
import { GitPathSchema, type GitDiff, type GitFile, type GitWork } from '@multivac/contracts';
import { isPathWithin } from '../modules/sessions/working-directory.js';
import type { BrowserGit, GitBoundary } from './controlled-git-channel.js';
import { workingGitBoundary } from './git-read-service.js';
import { additions, fail } from './session-git-diff.js';
import { candidates, changes, others } from './session-git-commands.js';

async function inspect(path: string) {
  return lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
}
export async function repository(root: string, protectedPaths: readonly string[]) {
  if ((await lstat(root)).isSymbolicLink()) fail('UNSAFE_TARGET');
  const entry = await inspect(join(root, '.git'));
  if (!entry) fail('NOT_REPOSITORY');
  if (entry.isSymbolicLink() || (entry.isFile() && entry.nlink !== 1)) fail('UNSAFE_TARGET');
  const boundary = await workingGitBoundary(root, protectedPaths).catch(() => fail('UNSUPPORTED_REPOSITORY'));
  const { gitDirectory: git, commonDirectory: common } = boundary;
  for (const dir of ['objects', 'refs', 'objects/info', 'objects/pack', 'info']) {
    const stat = await inspect(join(common, dir));
    if (stat && !stat.isDirectory()) fail('UNSAFE_TARGET');
  }
  if (await inspect(join(common, 'objects/info/alternates')) || await inspect(join(common, 'commondir')) || await inspect(join(common, 'info/grafts'))) fail('UNSUPPORTED_REPOSITORY');
  for (const path of ['HEAD', 'index', 'commondir', 'gitdir', 'config.worktree'].map(p => join(git, p)).concat(['config', 'packed-refs', 'shallow'].map(p => join(common, p)))) {
    const stat = await inspect(path);
    if (stat && (!stat.isFile() || stat.nlink !== 1)) fail('UNSAFE_TARGET');
  }
  return boundary;
}

export async function protectedRoots(paths: readonly string[]) {
  return Promise.all(paths.map(p => realpath(p).catch(() => resolve(p))));
}
export class Worktree {
  constructor(private readonly boundary: GitBoundary, private readonly protectedPaths: readonly string[], private readonly signal: AbortSignal,
    private readonly locate: (path: string) => Promise<string>) {}

  async check(path: string) {
    this.signal.throwIfAborted();
    if (!Check(GitPathSchema, path)) return 'unsafe';
    const target = join(this.boundary.directory, path);
    if (this.protectedPaths.some(root => isPathWithin(root, target))) return 'unsafe';
    let current = this.boundary.directory;
    for (const segment of path.split('/')) {
      current = join(current, segment);
      const stat = await inspect(current);
      if (!stat) return 'missing';
      if (current === target) {
        if (!stat.isFile() || stat.nlink !== 1) return 'unsafe';
        const actual = await this.locate(path).catch(() => null);
        return actual && !this.protectedPaths.some(root => isPathWithin(root, actual)) ? 'file' : 'unsafe';
      }
      if (!stat.isDirectory() || await inspect(join(current, '.git'))) return 'unsafe';
    }
    return 'unsafe';
  }

  private remaining = 4 * 1024 * 1024;
  async untracked(path: string): Promise<{ stat: GitFile['stat']; patch: GitDiff['patch'] }> {
    const handle = await open(join(this.boundary.directory, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1) fail('UNSAFE_TARGET');
      if (stat.size > Math.min(512 * 1024, this.remaining)) return { stat: { kind: 'unknown', reason: 'limit' }, patch: { kind: 'tooLarge' } };
      this.remaining -= stat.size;
      const buffer = Buffer.alloc(stat.size);
      if ((await handle.read(buffer, 0, stat.size, 0)).bytesRead !== stat.size) fail('STALE');
      return additions(buffer);
    } finally { await handle.close(); }
  }

  async list(git: BrowserGit, head: GitWork['head'], stats = true): Promise<GitWork> {
    const rows: GitWork['rows'] = [];
    const initial = await candidates(git);
    let limited = false, unsupported = initial.unsupported, batches = 0, size = 0;
    let paths: string[] = [];
    const flush = async () => {
      if (!paths.length) return;
      const result = await changes(git, { kind: 'unstaged' }, paths);
      unsupported ||= result.unsupported;
      for (const file of result.files) {
        if (!paths.includes(file.path) || file.status === 'R') fail('STALE');
        rows.push({ group: 'unstaged', file });
      }
      paths = []; size = 0; batches++;
    };
    for (const file of initial.files) {
      if (rows.length + paths.length >= 500) { limited = true; break; }
      if (await this.check(file.path) !== (file.status === 'D' ? 'missing' : 'file')) { unsupported = true; continue; }
      const length = Buffer.byteLength(file.path) + 1;
      if (size + length > 32768) await flush();
      if (batches >= 8) { limited = true; break; }
      paths.push(file.path); size += length;
    }
    await flush();
    const staged = await changes(git, { kind: 'staged', head });
    unsupported ||= staged.unsupported;
    for (const file of staged.files) {
      if (rows.length >= 500) { limited = true; break; }
      if (await this.check(file.path) === 'unsafe' || (file.status === 'R' && await this.check(file.from) === 'unsafe')) { unsupported = true; continue; }
      rows.push({ group: 'staged', file });
    }
    for (const path of await others(git)) {
      if (rows.length >= 500) { limited = true; break; }
      if (await this.check(path) !== 'file') { unsupported = true; continue; }
      if (!stats) {
        rows.push({ group: 'untracked', file: { status: 'A', path, stat: { kind: 'unknown', reason: 'unsupported' } } });
        continue;
      }
      const { stat } = await this.untracked(path).catch(() => ({ stat: { kind: 'unknown', reason: 'unreadable' } as const }));
      rows.push({ group: 'untracked', file: { status: 'A', path, stat } });
    }
    const coverage = limited ? unsupported ? 'limitedAndUnsupported' : 'limited' : unsupported ? 'unsupported' : 'complete';
    return { head, rows, coverage, observedAt: new Date().toISOString(), consistency: 'bestEffort' };
  }
}
