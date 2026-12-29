import type { DeviceControl, DeviceTaskDetail, InboxItem, Task, TaskRelationSummary } from '@multivac/contracts';
import { controlTask, isRejected, pendingCommandId, readTaskDetail, readTaskPage, settleCommand, type TaskPageQuery } from '../../data/device-business.js';
import { mobileWritable } from '../../data/mobile-runtime.js';
import { taskStatusView } from '../../features/tasks/task-panel-state.js';

export type TaskGroupId = 'attention' | 'running' | 'idle' | 'done';
export const TASK_GROUPS: readonly { id: TaskGroupId; label: string }[] = [
  { id: 'attention', label: '需要你处理' }, { id: 'running', label: '执行中' },
  { id: 'idle', label: '待开始' }, { id: 'done', label: '已完成' },
];

const finished = (task: Task) => task.status === 'done' || task.status === 'cancelled';
/** 子项由父任务的执行统一处理，不能单独启动或暂停。 */
export const ownedByParent = (task: Task) => !!task.executionTaskId && !finished(task) && task.status !== 'review';

/** 每个任务待你决定的请求；同一任务有多项时先处理成果验收。提醒不要求决定，不计入。 */
export function pendingByTask(items: readonly InboxItem[]): Map<string, InboxItem> {
  const pending = new Map<string, InboxItem>();
  for (const item of items) {
    if (item.status !== 'pending' || !item.taskId || item.kind === 'notification') continue;
    if (!pending.has(item.taskId) || item.kind === 'review') pending.set(item.taskId, item);
  }
  return pending;
}

export function taskGroup(task: Task, pending?: InboxItem): TaskGroupId {
  if (finished(task)) return 'done';
  if (pending || ['review', 'failed', 'recovery'].includes(task.status)) return 'attention';
  if (task.status === 'running' || (task.executionTaskId && task.executionProgress === 'processing')) return 'running';
  return 'idle';
}

const PENDING_LABELS: Record<InboxItem['kind'], string> = {
  review: '待验收', clarification: '待回应', recovery: '待恢复', authorization: '待授权', mcp: '待授权', notification: '有提醒',
};
/** 状态文字与色调，列表、详情和日常关联处处一致。 */
export function taskStatus(task: Task, pending?: InboxItem, relation?: TaskRelationSummary): { label: string; tone: 'warn' | 'danger' | 'info' | 'ok' | 'muted' } {
  const group = taskGroup(task, pending);
  const label = pending && group !== 'done' ? PENDING_LABELS[pending.kind] : taskStatusView(task, [], relation).label;
  if (!pending && ['failed', 'recovery'].includes(task.status)) return { label, tone: 'danger' };
  if (group === 'done') return { label, tone: task.status === 'done' ? 'ok' : 'muted' };
  return { label, tone: group === 'attention' ? 'warn' : group === 'running' ? 'info' : 'muted' };
}

export type TaskAction =
  | { kind: 'inbox'; requestId: string; label: string }
  | { kind: 'control'; action: DeviceControl['action']; label: string }
  | { kind: 'parent'; taskId: string }
  | { kind: 'none'; hint: string };

const REQUEST_LABELS: Record<InboxItem['kind'], string> = {
  review: '去验收', clarification: '去回应', recovery: '去恢复', authorization: '去授权', mcp: '去授权', notification: '查看提醒',
};

/** 任务此刻唯一的主操作。人工决定只在 Inbox 提交，任务页不提供绕过原请求的入口。 */
export function taskAction(task: Task, pending?: InboxItem): TaskAction {
  if (finished(task)) return { kind: 'none', hint: '' };
  if (pending) return { kind: 'inbox', requestId: pending.id, label: REQUEST_LABELS[pending.kind] };
  if (task.executionTaskId && ownedByParent(task)) return { kind: 'parent', taskId: task.executionTaskId };
  if (task.humanOnly) return { kind: 'none', hint: '这项任务由你自己完成，请在电脑上标记完成。' };

  const awaitingResume = !!task.humanResumeIntent && task.pauseSource === 'human' && ['paused', 'waiting'].includes(task.status);
  if (awaitingResume || ['queued', 'running', 'waiting'].includes(task.status)) return { kind: 'control', action: 'pause', label: '暂停' };
  if (task.status === 'idle') return { kind: 'control', action: 'start', label: '启动任务' };
  if (task.status === 'failed') return { kind: 'control', action: 'start', label: '重新启动' };
  if (task.status === 'paused') return { kind: 'control', action: 'resume', label: '继续' };
  return { kind: 'none', hint: task.status === 'review' ? '成果正在审核，需要你决定时会出现在 Inbox。' : '正在核对上次执行，需要你决定时会出现在 Inbox。' };
}

/** uncertain 记下提交时的版本，读回相同版本说明操作尚未生效。 */
export type ControlState = { kind: 'sending' } | { kind: 'uncertain'; revision: number } | { kind: 'notice'; message: string };
export interface TaskFilter { query: string; projectId: string | null }

export interface DeviceTasksState {
  filter: TaskFilter;
  /** loading 只表示还没有任何可显示的内容；已有内容时刷新失败保留旧列表。 */
  list: 'loading' | 'ready' | 'error';
  error: string;
  /** 已显示内容所属的筛选，用来区分“没有任务”和“没有找到”。 */
  filtered: boolean;
  open: readonly string[];
  done: readonly string[];
  doneTotal: number;
  loadingMore: boolean;
  tasks: Readonly<Record<string, Task>>;
  relations: Readonly<Record<string, TaskRelationSummary>>;
  controls: Readonly<Record<string, ControlState>>;
}

const PAGE = 100;
const DONE_PAGE = 20;
const messageOf = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;
const isCurrent = (current: Task | undefined, next: Task) => !current || next.revision >= current.revision;

/** 设备端任务事实：列表、详情与控制回执共用一份，旧响应不能覆盖更新的版本。 */
export class DeviceTasksStore {
  private state: DeviceTasksState = {
    filter: { query: '', projectId: null }, list: 'loading', error: '', filtered: false,
    open: [], done: [], doneTotal: 0, loadingMore: false, tasks: {}, relations: {}, controls: {},
  };
  private readonly listeners = new Set<() => void>();
  private reading: { filter: TaskFilter; promise: Promise<void> } | null = null;
  private doneWanted = DONE_PAGE;

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  snapshot = () => this.state;
  private patch(patch: Partial<DeviceTasksState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  /** 合并读取到的任务；返回各任务当前最新的事实。 */
  merge = (tasks: readonly Task[], relations?: Readonly<Record<string, TaskRelationSummary>>) => {
    const next = { ...this.state.tasks };
    for (const task of tasks) if (isCurrent(next[task.taskId], task)) next[task.taskId] = task;
    this.patch({ tasks: next, ...(relations ? { relations: { ...this.state.relations, ...relations } } : {}) });
  };

  setFilter = (filter: TaskFilter) => {
    const { query, projectId } = this.state.filter;
    if (filter.query === query && filter.projectId === projectId) return;
    this.doneWanted = DONE_PAGE;
    this.patch({ filter });
    void this.refresh();
  };

  loadMoreDone = async () => {
    if (this.state.loadingMore) return;
    this.doneWanted = this.state.done.length + DONE_PAGE;
    this.patch({ loadingMore: true });
    // 正在进行的读取仍按原数量返回，等它结束后再读一轮。
    await this.reading?.promise;
    await this.refresh();
    this.patch({ loadingMore: false });
  };

  /** 同一筛选只保留一轮读取；筛选变化后旧一轮的结果不再写入。 */
  refresh = (): Promise<void> => {
    const { filter } = this.state;
    if (this.reading?.filter === filter) return this.reading.promise;
    const promise = this.readList(filter).finally(() => { if (this.reading?.promise === promise) this.reading = null; });
    this.reading = { filter, promise };
    return promise;
  };

  private async readList(filter: TaskFilter): Promise<void> {
    const scope: TaskPageQuery = {
      sort: 'recent',
      ...(filter.query.trim() ? { query: filter.query.trim() } : {}),
      ...(filter.projectId ? { projectId: filter.projectId } : {}),
    };
    try {
      const [open, done] = await Promise.all([
        this.readPages({ ...scope, viewStatus: 'unfinished', includeRelations: 'true' }, PAGE, Infinity),
        this.readPages({ ...scope, statuses: 'done,cancelled' }, DONE_PAGE, this.doneWanted),
      ]);
      if (this.state.filter !== filter) return;
      this.merge([...open.tasks, ...done.tasks], open.relations);
      this.patch({
        list: 'ready', error: '', filtered: !!scope.query || !!scope.projectId,
        open: open.tasks.map(task => task.taskId), done: done.tasks.map(task => task.taskId), doneTotal: done.total,
      });
    } catch (error) {
      if (this.state.filter !== filter) return;
      this.patch({ list: this.state.list === 'ready' ? 'ready' : 'error', error: messageOf(error, '任务未读取，请重试。') });
    }
  }

  /** 逐页读到 wanted 条或读完；翻页期间列表可能变化，按任务去重。 */
  private async readPages(query: TaskPageQuery, limit: number, wanted: number) {
    const tasks = new Map<string, Task>();
    const relations: Record<string, TaskRelationSummary> = {};
    let offset = 0;
    for (;;) {
      const page = await readTaskPage({ ...query, limit: String(limit), offset: String(offset) }, AbortSignal.timeout(15_000));
      for (const task of page.tasks) tasks.set(task.taskId, task);
      Object.assign(relations, page.relations);
      if (page.nextOffset === null || page.nextOffset <= offset || tasks.size >= wanted) return { tasks: [...tasks.values()], relations, total: page.total };
      offset = page.nextOffset;
    }
  }

  readDetail = async (taskId: string, before?: number, signal?: AbortSignal): Promise<DeviceTaskDetail> => {
    const detail = await readTaskDetail(taskId, before, signal);
    if (detail.task.taskId !== taskId) throw new Error('任务详情与所选任务不一致，请重试。');
    this.merge([detail.task]);
    return detail;
  };

  private setControl(taskId: string, control: ControlState | null) {
    const { [taskId]: _previous, ...others } = this.state.controls;
    this.patch({ controls: control ? { ...others, [taskId]: control } : others });
  }

  /**
   * 提交启动、暂停或继续。冲突后只重读，不代替用户按新版本再次提交；
   * 结果不明时先读回任务核对，仍无法确认就停在待核对，不自动重发。
   */
  control = async (task: Task, action: DeviceControl['action']): Promise<void> => {
    const { taskId, revision } = task;
    const current = this.state.controls[taskId];
    if (!mobileWritable() || current?.kind === 'sending' || current?.kind === 'uncertain') return;

    const slot = `control:${taskId}`;
    const input: DeviceControl = { commandId: pendingCommandId(slot, [revision, action]), revision, action };
    this.setControl(taskId, { kind: 'sending' });
    try {
      const receipt = await controlTask(taskId, input);
      settleCommand(slot);
      this.merge([receipt.task]);
      this.setControl(taskId, null);
    } catch (error) {
      if (!isRejected(error)) { await this.check(taskId, revision); return; }
      settleCommand(slot);
      this.setControl(taskId, { kind: 'notice', message: error.status === 409 ? '任务状态已变化，请核对后再操作。' : error.message });
      await this.readDetail(taskId).catch(() => undefined);
    }
  };

  /** 核对结果不明的操作，只读取，不重新提交。 */
  check = async (taskId: string, sentRevision: number): Promise<void> => {
    this.setControl(taskId, { kind: 'sending' });
    try {
      const { task } = await this.readDetail(taskId);
      const changed = task.revision > sentRevision;
      if (changed) settleCommand(`control:${taskId}`);
      this.setControl(taskId, { kind: 'notice', message: changed ? '已读取最新状态，请核对操作结果。' : '任务状态没有变化，可以重试，不会重复执行。' });
    } catch {
      this.setControl(taskId, { kind: 'uncertain', revision: sentRevision });
    }
  };
}
