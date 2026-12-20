import { Check } from 'typebox/value';
import { GitBranchQuerySchema, type GitBranches, type GitPin, GitCommitSchema, GitPageSchema, GitSelectionSchema, type GitDetail, type GitDiff, type GitHistory, type GitWork, type SessionGit, type WorkspaceSession } from '@multivac/contracts';
import type { BrowserGit, ControlledGitChannel, GitBoundary } from './controlled-git-channel.js';
import type { SessionFilesService } from './session-files-service.js';
import { changes, describe, headOf, history, patch } from './session-git-commands.js';
import { branches, compare, verifyPin } from './session-git-refs.js';
import { fail, GitQueryError } from './session-git-diff.js';
import { protectedRoots, repository, Worktree } from './session-git-worktree.js';

async function detail(git: BrowserGit, pin: GitPin, sha: string): Promise<GitDetail> {
  const info = await describe(git, pin, sha);
  const { files, unsupported } = await changes(git, { kind: 'commit', sha, base: info.base });
  return { ...info, files: files.slice(0, 500), coverage: files.length > 500 ? unsupported ? 'limitedAndUnsupported' : 'limited' : unsupported ? 'unsupported' : 'complete' };
}

export class SessionGitService implements SessionGit {
  constructor(private readonly options: {
    channel: ControlledGitChannel; files: SessionFilesService; protectedPaths: readonly string[];
    session: (id: string) => Pick<WorkspaceSession, 'kind' | 'archivedAt' | 'host' | 'taskId' | 'workingDirectory'>;
    managed: (id: string) => boolean;
  }) {}

  private async query<T extends GitBranches | GitWork | GitHistory | GitDetail | GitDiff>(id: string, root: string, signal: AbortSignal, source: 'work' | 'history', pin: GitPin | undefined,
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
      if (pin) await verifyPin(git, head, pin);
      const recheck = async () => {
        const after = await headOf(git);
        if (pin) await verifyPin(git, after, pin);
        else if (JSON.stringify(after) !== JSON.stringify(head)) fail('STALE');
      };
      const tree = new Worktree(checked, await protectedRoots(protectedPaths), combined, async path => (await files.locate(id, path, root)).absolute);
      const value = await action(git, head, tree).catch(async error => {
        if (error instanceof GitQueryError && error.code === 'SELECTION_MISSING') await recheck();
        throw error;
      });
      // 最终补丁耗尽通道额度时不能再启动 Git。
      if (!('patch' in value && value.patch.kind === 'tooLarge')) await recheck();
      if (JSON.stringify(await boundary()) !== JSON.stringify(checked)) fail('ROOT_CHANGED');
      combined.throwIfAborted();
      return value;
    });
  }
  work: SessionGit['work'] = (id, { root }, signal) => this.query(id, root, signal, 'work', undefined, (git, head, tree) => tree.list(git, head));
  branches: SessionGit['branches'] = async (id, input, signal) => {
    if (!Check(GitBranchQuerySchema, input)) fail('INVALID_REQUEST');
    return this.query(id, input.root, signal, 'history', undefined, (git, head) => branches(git, head, input));
  };
  history: SessionGit['history'] = async (id, page, signal) => {
    if (!Check(GitPageSchema, page)) fail('INVALID_REQUEST');
    return this.query(id, page.root, signal, 'history', page, async (git, head) => {
      const result = await history(git, head, page);
      if (!page.offset) result.comparison = await compare(git, head, page);
      return result;
    });
  };
  commit: SessionGit['commit'] = async (id, input, signal) => {
    if (!Check(GitCommitSchema, input)) fail('INVALID_REQUEST');
    return this.query(id, input.root, signal, 'history', input, git => detail(git, input, input.sha));
  };
  diff: SessionGit['diff'] = async (id, input, signal) => {
    if (!Check(GitSelectionSchema, input)) fail('INVALID_REQUEST');
    const { root, ...target } = input;
    if (target.source === 'commit') return this.query(id, root, signal, 'history', target, async git => {
      const { files, base } = await detail(git, target, target.sha);
      const file = files.find(row => row.path === target.path) ?? fail('SELECTION_MISSING');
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
