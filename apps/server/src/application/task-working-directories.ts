import type { Project, Task, TaskRun, WorkingDirectory } from '@multivac/contracts';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { checkLocalPath } from '../host/paths.js';
import { requireWorkspaceShell } from '../host/commands.js';
import { isPathWithin } from '../modules/sessions/working-directory.js';
import { taskBranchName, taskDirectoryName } from './task-directory-names.js';
import { prepareNodeDependencies } from './task-node-dependencies.js';
import { planSnapshot } from './task-snapshot.js';
import { planWorktree } from './task-worktree.js';

/** 只由服务端分配目录；从不向用户工作树写回、覆盖或清理成果。 */
export class TaskWorkingDirectories {
  constructor(private readonly root: string, private readonly project: (id: string) => Project, private readonly protectedPaths: readonly string[] = []) {}

  async prepare(task: Task, runId: string, signal: AbortSignal,
    record?: (intent: NonNullable<TaskRun['directoryIntent']>) => void): Promise<{ directory: WorkingDirectory; baseline: string | null }> {
    signal.throwIfAborted();
    requireWorkspaceShell();
    const name = taskDirectoryName(task, runId);
    const base = resolve(this.root, 'tasks');
    const target = join(base, name);
    checkLocalPath(target);
    const source = await this.sourceRoot(task);
    if (source && (isPathWithin(source, base) || isPathWithin(base, source))) throw new Error('任务来源与运行目录重叠。');
    const repo = source ? await planWorktree(source, this.protectedPaths, signal) : null;
    const copy = source && !repo ? await planSnapshot(source, signal) : undefined;
    const baseline = repo?.baseline ?? null;
    const branch = repo ? taskBranchName(name) : null;
    if (repo && !branch) throw new Error('无法确定任务独立分支。');
    const directory: WorkingDirectory = { kind: repo ? 'worktree' : 'task-isolated', path: target };
    signal.throwIfAborted();
    record?.({ directory, baseline, branch });
    signal.throwIfAborted();
    await mkdir(base, { recursive: true, mode: 0o700 });
    if ((await lstat(base)).isSymbolicLink() || await realpath(base) !== join(await realpath(this.root), 'tasks')) {
      throw new Error('任务目录根发生变化，未启动执行。');
    }
    signal.throwIfAborted();
    if (repo) await repo.create(target, branch!);
    else if (copy) await copy(target);
    else await mkdir(target, { mode: 0o700 });
    signal.throwIfAborted();
    return { directory, baseline };
  }

  /**
   * 每次执行前为 worktree 补齐 Node 依赖（新建或沿用的目录均适用，已准备过的跳过）。
   * 失败不阻止任务：提示词会说明依赖不可用，由模型据实处理。
   */
  async prepareDependencies(task: Task, directory: WorkingDirectory, signal: AbortSignal): Promise<void> {
    if (directory.kind !== 'worktree') return;
    try {
      const sourceRoot = await this.sourceRoot(task);
      if (sourceRoot) await prepareNodeDependencies(sourceRoot, directory.path, signal);
    } catch (error) {
      signal.throwIfAborted();
      console.warn('任务目录依赖准备失败，按未准备继续。', { task: task.taskId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** 项目主目录的真实路径；与内部数据或凭据目录重叠时拒绝作为任务来源。 */
  private async sourceRoot(task: Task): Promise<string | null> {
    const source = task.projectId ? this.project(task.projectId).directories[0]?.path : undefined;
    if (!source) return null;
    checkLocalPath(source);
    const sourceRoot = await realpath(source);
    for (const protectedPath of this.protectedPaths) {
      let protectedRoot = resolve(protectedPath);
      try { protectedRoot = await realpath(protectedPath); } catch { /* 缺失路径也不作为任务资料。 */ }
      if (isPathWithin(sourceRoot, protectedRoot) || isPathWithin(protectedRoot, sourceRoot)) throw new Error('任务来源与内部数据或凭据目录重叠，未创建执行快照。');
    }
    return sourceRoot;
  }
}
