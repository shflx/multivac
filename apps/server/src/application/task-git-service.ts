import { lstat, realpath } from 'node:fs/promises';
import { readGitMetadata, safeGitFile, workingGitBoundary } from './git-read-service.js';
import { checkLocalPath } from '../host/paths.js';
import { join, relative, resolve } from 'node:path';
import { isPathWithin } from '../modules/sessions/working-directory.js';
import { TaskServiceError } from '../modules/tasks/task-error.js';
import { taskBranchName } from './task-directory-names.js';
import { ControlledGitChannel, resolveGitCommitIdentity, type ControlledGit, type GitBoundary, type ReadGlobalGitIdentity } from './controlled-git-channel.js';

export interface TaskGitSource { runId: string; directory: string; sourceDirectory: string }
export interface TaskGitOptions {
  workRoot: string;
  source: (sessionId: string) => TaskGitSource;
  lease: (sessionId: string, phase: 'starting' | 'settled', marker: string, bytes: number) => number;
  protectedPaths?: readonly string[];
  globalConfigEnvironment?: NodeJS.ProcessEnv;
}
const fail = (message: string): never => { throw new TaskServiceError('INVALID_REQUEST', message); };

export async function validateGitPaths(boundary: GitBoundary, paths: readonly string[]): Promise<string[]> {
  return Promise.all(paths.map(async path => {
    if (!safeGitFile(path)) fail('Git 文件路径必须是任务目录内的相对文件路径。');
    const target = resolve(boundary.directory, path);
    if (!isPathWithin(boundary.directory, target)) fail('Git 文件路径超出任务目录。');
    checkLocalPath(target);
    let current = boundary.directory;
    for (const part of path.split('/')) {
      current = join(current, part);
      try {
        const stat = await lstat(current);
        if (stat.isSymbolicLink() || stat.isFile() && stat.nlink > 1) fail('Git 提交通道不接受符号链接或硬链接原件。');
        if (current === target && stat.isDirectory()) fail('请逐项列出需要提交的文件，不提交整个目录。');
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    return path;
  }));
}

/** Git 专用进程只访问固定 worktree 与所需元数据；共用 shell 也能操作 Git 元数据，本通道仍提供固定边界的可核对入口。 */
export class TaskGitService {
  readonly channel: ControlledGitChannel;
  constructor(private readonly options: TaskGitOptions) {
    this.channel = new ControlledGitChannel(options.protectedPaths, options.globalConfigEnvironment);
  }
  processesStopped(sessionId: string): boolean { return this.channel.processesStopped(sessionId); }
  dispose(): Promise<void> { return this.channel.dispose(); }
  async readBoundary(sessionId: string): Promise<GitBoundary> {
    const source = this.options.source(sessionId);
    return { ...await this.boundary(source), identity: source.runId };
  }

  private async boundary(source: TaskGitSource): Promise<GitBoundary> {
    checkLocalPath(source.directory);
    const directory = await realpath(source.directory);
    const root = await realpath(join(this.options.workRoot, 'tasks'));
    const name = relative(root, directory);
    const branchName = taskBranchName(name);
    if (root !== join(await realpath(this.options.workRoot), 'tasks') || !branchName
      || resolve(source.directory) !== join(resolve(this.options.workRoot), 'tasks', name)) fail('任务执行目录发生变化，未执行 Git 操作。');
    const { commonDirectory } = await workingGitBoundary(source.sourceDirectory, this.options.protectedPaths ?? []);
    const gitDirectory = join(commonDirectory, 'worktrees', name);
    checkLocalPath(gitDirectory);
    if (await realpath(gitDirectory) !== gitDirectory) fail('任务 Git 元数据发生变化。');
    // Git for Windows 使用正斜杠写入绝对指针。仍只接受服务端为该任务分配的元数据路径。
    const pointer = await readGitMetadata(join(directory, '.git'));
    const expected = process.platform === 'win32' ? pointer.replaceAll('/', '\\') : pointer;
    if (expected !== `gitdir: ${gitDirectory}`) fail('任务 worktree 与项目仓库的关联发生变化。');
    const current = await workingGitBoundary(directory, this.options.protectedPaths ?? []);
    if (current.gitDirectory !== gitDirectory || current.commonDirectory !== commonDirectory) fail('任务 worktree 与项目仓库的关联发生变化。');
    const branch = `refs/heads/${branchName}`;
    if (await readGitMetadata(join(gitDirectory, 'HEAD')) !== `ref: ${branch}`) fail('任务分支发生变化，未执行 Git 操作。');
    return { directory, gitDirectory, commonDirectory, branch };
  }

  private async operation<T>(sessionId: string, signal: AbortSignal, inputBytes: number,
    action: (git: ControlledGit, boundary: GitBoundary, readGlobalIdentity: ReadGlobalGitIdentity) => Promise<T>): Promise<T> {
    const source = this.options.source(sessionId);
    return this.channel.run(sessionId, signal, {
      inputBytes,
      lease: (phase, marker, bytes) => this.options.lease(sessionId, phase, marker, bytes),
      boundary: async () => {
        const current = this.options.source(sessionId);
        if (current.runId !== source.runId || current.directory !== source.directory || current.sourceDirectory !== source.sourceDirectory) fail('任务执行边界已失效，未继续 Git 操作。');
        return { ...await this.boundary(current), identity: current.runId };
      },
    }, action);
  }

  async inspect(sessionId: string, input: { staged?: boolean; paths?: string[] }, signal: AbortSignal): Promise<string> {
    return this.operation(sessionId, signal, 0, async (git, boundary) => {
      const paths = await validateGitPaths(boundary, input.paths ?? []);
      const head = (await git(['rev-parse', '--verify', 'HEAD'])).trim();
      const status = await git(['status', '--short', '--untracked-files=normal', '--ignore-submodules=all', '--', ...paths]);
      const diff = await git(['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', ...(input.staged ? ['--cached'] : []), '--', ...paths]);
      return `HEAD：${head}\n状态：\n${status || '工作区干净。\n'}${input.staged ? '已暂存' : '未暂存'}差异：\n${diff || '没有差异。'}`;
    });
  }

  async commit(sessionId: string, input: { paths: string[]; message: string }, signal: AbortSignal): Promise<string> {
    if (!input.paths.length || input.paths.length > 100 || !input.message.trim() || input.message.length > 16000) fail('提交须指定 1–100 个文件和非空提交信息。');
    return this.operation(sessionId, signal, Buffer.byteLength(input.message, 'utf8'), async (git, boundary, readGlobalIdentity) => {
      const paths = await validateGitPaths(boundary, input.paths);
      const identity = await resolveGitCommitIdentity(git, readGlobalIdentity);
      await git(['add', '--', ...paths]);
      await git(['commit', '--only', '--no-gpg-sign', '--no-verify', '-m', input.message, '--', ...paths], false, identity);
      const head = (await git(['rev-parse', '--verify', 'HEAD'])).trim();
      const summary = await git(['show', '--no-ext-diff', '--no-textconv', '--format=short', '--stat', '--no-renames', head]);
      return `本地提交已创建：${head}\n${summary}\n尚未发布远端。`;
    });
  }
}
