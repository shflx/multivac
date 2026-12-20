import { Check } from 'typebox/value';
import { GitCommitSchema, GitPageSchema, GitSelectionSchema, type GitDetail, type GitDiff, type GitHistory, type GitWork, type SessionGit, type WorkspaceSession } from '@multivac/contracts';
import type { BrowserGit, ControlledGitChannel, GitBoundary } from './controlled-git-channel.js';
import type { SessionFilesService } from './session-files-service.js';
import { changes, describe, headOf, history, patch } from './session-git-commands.js';
import { fail } from './session-git-diff.js';
import { protectedRoots, repository, Worktree } from './session-git-worktree.js';

async function detail(git: BrowserGit, head: string, sha: string): Promise<GitDetail> {
  const info = await describe(git, head, sha);
  const { files, unsupported } = await changes(git, { kind: 'commit', sha, base: info.base });
  return { ...info, files: files.slice(0, 500), coverage: files.length > 500 ? unsupported ? 'limitedAndUnsupported' : 'limited' : unsupported ? 'unsupported' : 'complete' };
}

export class SessionGitService implements SessionGit {
  constructor(private readonly options: {
    channel: ControlledGitChannel; files: SessionFilesService; protectedPaths: readonly string[];
    session: (id: string) => Pick<WorkspaceSession, 'kind' | 'archivedAt' | 'host' | 'taskId' | 'workingDirectory'>;
    managed: (id: string) => boolean;
  }) {}

  private async query<T extends GitWork | GitHistory | GitDetail | GitDiff>(id: string, root: string, signal: AbortSignal, source: 'work' | 'history', expected: string | undefined,
    action: (git: BrowserGit, head: GitWork['head'], tree: Worktree) => Promise<T>): Promise<T> {
    const { session, managed, files, channel, protectedPaths } = this.options;
    const boundary = async (): Promise<GitBoundary> => {
      let record;
      try { record = session(id); } catch { return fail('SESSION_UNAVAILABLE'); }
      if (record.kind !== 'work' || record.archivedAt || record.host || record.taskId || !record.workingDirectory || managed(id)) fail('SESSION_UNAVAILABLE');
      if (record.workingDirectory.path !== root) fail('ROOT_CHANGED');
      await files.locate(id, '', root).catch(() => fail('UNSAFE_TARGET'));
      return { ...await repository(root, protectedPaths), identity: JSON.stringify([id, root, record.workingDirectory.kind]) };
    };
    return channel.browse(id, signal, boundary, source, async (git, checked, combined) => {
      const head = await headOf(git);
      if (expected && (head.kind !== 'commit' || head.sha !== expected)) fail('STALE');
      const value = await action(git, head, new Worktree(checked, await protectedRoots(protectedPaths), combined, async path => (await files.locate(id, path, root)).absolute));
      // 最终补丁耗尽通道额度时只能返回超限状态，不能再启动一次 HEAD 查询。
      if (!('patch' in value && value.patch.kind === 'tooLarge') && JSON.stringify(await headOf(git)) !== JSON.stringify(head)) fail('STALE');
      if (JSON.stringify(await boundary()) !== JSON.stringify(checked)) fail('ROOT_CHANGED');
      combined.throwIfAborted();
      return value;
    });
  }
  work: SessionGit['work'] = (id, { root }, signal) => this.query(id, root, signal, 'work', undefined, (git, head, tree) => tree.list(git, head));
  history: SessionGit['history'] = async (id, page, signal) => {
    if (!Check(GitPageSchema, page) || (page.offset && !page.head)) fail('INVALID_REQUEST');
    return this.query(id, page.root, signal, 'history', page.head, (git, head) => history(git, head, page));
  };
  commit: SessionGit['commit'] = async (id, input, signal) => {
    if (!Check(GitCommitSchema, input)) fail('INVALID_REQUEST');
    return this.query(id, input.root, signal, 'history', input.head, git => detail(git, input.head, input.sha));
  };
  diff: SessionGit['diff'] = async (id, input, signal) => {
    if (!Check(GitSelectionSchema, input)) fail('INVALID_REQUEST');
    const { root, ...target } = input;
    if (target.source === 'commit') return this.query(id, root, signal, 'history', target.head, async git => {
      const { files, base } = await detail(git, target.head, target.sha);
      const file = files.find(row => row.path === target.path) ?? fail('STALE');
      return { target, file, patch: await patch(git, { kind: 'commit', sha: target.sha, base }, file), canOpenCurrent: false };
    });
    return this.query(id, root, signal, 'work', undefined, async (git, head, tree) => {
      const { rows } = await tree.list(git, head, false);
      const file = rows.find(row => row.group === target.group && row.file.path === target.path)?.file ?? fail('STALE');
      const current = await tree.check(file.path);
      if (current === 'unsafe') fail('UNSAFE_TARGET');
      if (target.group === 'untracked') {
        if (current !== 'file') fail('STALE');
        const added = await tree.untracked(file.path);
        return { target, file: { ...file, stat: added.stat }, patch: added.patch, canOpenCurrent: true };
      }
      const result = await patch(git, target.group === 'staged' ? { kind: 'staged', head } : { kind: 'unstaged' }, file);
      return { target, file, patch: result, canOpenCurrent: file.status !== 'D' && current === 'file' };
    });
  };
}
