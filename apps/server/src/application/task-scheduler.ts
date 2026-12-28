import { satisfiesTaskDependency } from '@multivac/contracts';
import { randomUUID } from 'node:crypto';
import { freemem } from 'node:os';
import type { Task, TaskRun, TaskStatus } from '@multivac/contracts';
import type { TaskRunRepository, TaskRuntimeRepository } from '../modules/tasks/task.js';
import { settlePendingTools } from '../modules/tasks/task-control.js';
import { TaskService } from './task-service.js';
import { TaskServiceError } from '../modules/tasks/task-error.js';
import { TaskExecutionService } from './task-execution-service.js';

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}
export function previousOwnerStopped(run: TaskRun): boolean {
  return run.ownerPid !== undefined && !alive(run.ownerPid) && run.nativeLeaseFenced === true;
}
const PRIORITY = { high: 0, medium: 1, low: 2 };

/** 单服务调度所有任务；呈现列数与浏览器连接数不参与资源分配。 */
/** 排队原因会直接展示给用户，前置任务状态使用中文说法。 */
const STATUS_LABELS: Record<TaskStatus, string> = {
  idle: '未开始', queued: '排队中', running: '执行中', waiting: '阻塞', review: '审核中',
  paused: '已暂停', done: '已完成', cancelled: '已取消', failed: '执行失败', recovery: '恢复待确认',
};

export class TaskScheduler {
  private scheduled = false;
  private started = false;
  private disposed = false;
  private stopping = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  constructor(private readonly tasks: TaskService, private readonly execution: TaskExecutionService, private readonly runs: TaskRunRepository, private readonly runtime: TaskRuntimeRepository) {}

  /**
   * 显式启动：取得调度权、核对上次执行留下的运行、接入执行服务并开始调度。
   * 由装配方在所有协作对象就绪后调用一次；构造本身不产生任何副作用。
   */
  start(): this {
    if (this.started) throw new Error('任务调度已经启动。');
    this.started = true;
    this.tasks.facts((facts) => {
      const previous = facts.runtime.owner();
      if (previous && previous.ownerId !== this.execution.ownerId && alive(previous.pid)) throw new TaskServiceError('TASK_CONFLICT', '已有服务实例拥有任务调度权。');
      facts.runtime.claim(this.execution.ownerId, process.pid);
    });
    this.execution.attachScheduler(() => this.wake(), () => this.assertOwner());
    this.recover();
    // 任务事实提交后由装配方显式唤醒（见 TaskService.afterCommit）；定时唤醒兜底预算与资源变化。
    this.timer = setInterval(() => this.wake(), 1000);
    this.timer.unref();
    this.wake();
    return this;
  }
  assertOwner(): void {
    if (this.disposed || this.runtime.owner()?.ownerId !== this.execution.ownerId) throw new TaskServiceError('TASK_CONFLICT', '任务调度租约已失效。');
  }
  reconcileProcessExits(): void {
    if (this.disposed) return;
    this.assertOwner();
    for (const run of this.runs.active()) {
      if (run.ownerId !== this.execution.ownerId && run.status === 'recovery' && this.provenStopped(run)) this.reconcile(run, true);
    }
  }
  private provenStopped(run: TaskRun): boolean {
    return previousOwnerStopped(run) && !run.nativePendingIds?.length && this.execution.requiredProcessesStopped(run.runId);
  }
  private recover(): void {
    for (const old of this.runs.active()) {
      if (old.ownerId !== this.execution.ownerId) this.reconcile(old, this.provenStopped(old));
    }
    // 旧版可能已写入停止证明，却没有消费取消意图；此时运行已不在 active 中。
    const pending: TaskRun[] = [];
    let offset: number | null = 0;
    do {
      const page = this.tasks.list({ status: 'recovery', limit: 100, offset });
      for (const task of page.tasks) {
        const run = task.currentRunId && this.runs.get(task.currentRunId);
        if (run && run.taskId === task.taskId && run.stopConfirmed && run.stopIntent === 'cancel' && !run.nativePendingIds?.length) pending.push(run);
      }
      offset = page.nextOffset;
    } while (offset !== null);
    for (const run of pending) this.reconcile(run, true);
  }
  private reconcile(old: TaskRun, stopped: boolean): void {
    const cancelled = stopped && old.stopIntent === 'cancel';
    this.tasks.transitionRun(old, 'recovery', cancelled ? '停止已核实，已完成取消。' : '核对上次执行记录。', (task, facts) => {
      if (old.executionMode === 'workspace' && old.schedulerManaged && old.hasStarted === false && !old.stopIntent && task.status === 'queued') {
        old.ownerId = this.execution.ownerId; old.ownerPid = process.pid; facts.runs.save(old); return task;
      }
      if (stopped && !old.stopConfirmed && old.hasStarted !== false) {
        old.elapsedMs = Math.max(0, Date.now() - Date.parse(old.startedAt ?? old.createdAt));
      }
      old.stopConfirmed = stopped;
      settlePendingTools(old);
      old.status = cancelled ? 'cancelled' : 'recovery';
      old.reason = cancelled ? '旧执行已确认停止，任务已取消。' : stopped ? '旧服务已停止，检查点保留，等待用户恢复决定。' : '旧执行停止或副作用结果未确认，保留原租约。';
      facts.runs.save(old);
      if (old.cascadeCancelAt && !stopped) return this.execution.unverifiedCancellation(task, old, old.cascadeCancelAt);
      if (cancelled) return { ...task, status: 'cancelled', pauseSource: null, humanResumeIntent: null, reason: old.reason, nextStep: '查看已有记录和目录。' };
      return { ...task, status: 'recovery', pauseSource: 'environment', reason: old.reason, nextStep: '核对检查点、工具结果与恢复请求。' };
    });
    if (cancelled) this.execution.releaseCancelledChildren(old.taskId);
  }
  /** 安排一次调度核对；未启动、正在停止或已释放时不调度。 */
  wake(): void {
    if (!this.started || this.scheduled || this.disposed || this.stopping) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      if (this.disposed || this.stopping) return;
      try { this.drain(); }
      catch { this.dispose(); }
    });
  }
  private waiting(task: Task, reason: string): void {
    if (task.reason === reason) return;
    this.tasks.transition(task.taskId, { commandId: `queue:${randomUUID()}`, key: reason, kind: 'queued', summary: reason }, (current) => ({ ...current, reason, nextStep: '等待依赖、预算与执行资源满足条件。' }));
  }
  drain(): void {
    if (this.stopping) return;
    this.assertOwner();
    this.execution.observeProgress();
    // 先收集再消费，避免状态变化影响分页；慢模型准入不阻塞其他任务调度。
    const humanResumes: string[] = [];
    for (const status of ['paused', 'waiting'] as const) {
      let offset: number | null = 0;
      do {
        const page = this.tasks.list({ status, limit: 100, offset });
        humanResumes.push(...page.tasks.filter(task => task.humanResumeIntent).map(task => task.taskId));
        offset = page.nextOffset;
      } while (offset !== null);
    }
    for (const id of humanResumes) void this.execution.resumeAfterHuman(id);
    const queued: Task[] = [];
    let offset = 0;
    do {
      const page = this.tasks.list({ status: 'queued', limit: 100, offset });
      queued.push(...page.tasks);
      if (page.nextOffset === null) break;
      offset = page.nextOffset;
    } while (true);
    queued.sort((a, b) => PRIORITY[a.priority] - PRIORITY[b.priority] || a.createdAt.localeCompare(b.createdAt) || a.taskId.localeCompare(b.taskId));
    for (const task of queued) {
      if (task.humanOnly) continue;
      const run = task.currentRunId ? this.runs.get(task.currentRunId) : null;
      if (!run || run.hasStarted || run.stopIntent || run.stopConfirmed || run.ownerId !== this.execution.ownerId) continue;
      const dependency = task.dependencyIds.map((id) => this.tasks.get(id)).find((dep) => !satisfiesTaskDependency(dep.status));
      if (dependency) { this.waiting(task, `等待前置任务「${dependency.title}」进入审核中或已完成；前置任务目前${STATUS_LABELS[dependency.status]}。`); continue; }
      const budget = this.execution.budget(run.rootTaskId ?? task.taskId);
      if (budget.remainingRuns < 1 || !(budget.remainingMillis > 0) || budget.remainingBytes < 1) { void this.execution.stopForBudget(run.runId).catch(() => undefined); continue; }
      const path = run.directory?.path ?? run.directoryIntent?.directory.path;
      const conflict = path && this.runs.active().some(other => other.runId !== run.runId &&
        (other.directory?.path ?? other.directoryIntent?.directory.path) === path);
      if (conflict) { this.waiting(task, '目录仍被未确认停止的执行占用。'); continue; }
      if (freemem() < 64 * 1024 * 1024) { this.waiting(task, '可用内存不足，任务继续排队。'); continue; }
      this.execution.startQueued(run.runId);
    }
    for (const run of this.runs.active()) {
      if (!run.hasStarted || run.ownerId !== this.execution.ownerId || run.stopIntent) continue;
      const budget = this.execution.budget(run.rootTaskId ?? run.taskId);
      if (!(budget.remainingMillis > 0) || budget.remainingBytes <= 0) void this.execution.stopForBudget(run.runId).catch(() => undefined);
    }
  }
  /** 关闭阶段先停止调度，退出结算仍保留所有者租约。 */
  stopScheduling(): void {
    if (this.stopping) return;
    this.stopping = true; clearInterval(this.timer);
  }
  dispose(): void {
    this.stopScheduling(); this.disposed = true; this.runtime.release(this.execution.ownerId);
  }
}
