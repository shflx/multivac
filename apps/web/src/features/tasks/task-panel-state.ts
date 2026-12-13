import { taskViewStatus, type Task, type HumanRequest } from '@multivac/contracts';
import { CheckCircle2, CircleAlert, CircleDashed, CircleX, LoaderCircle, Pause } from 'lucide-react';
export const TASK_COLUMNS = [
  { id: 'idle', label: '未开始' }, { id: 'running', label: '执行中' }, { id: 'waiting', label: '阻塞' },
  { id: 'review', label: '审核中' }, { id: 'paused', label: '已暂停' }, { id: 'done', label: '已完成' }, { id: 'cancelled', label: '已取消' },
] as const;
export type TaskColumn = typeof TASK_COLUMNS[number]['id'];
/** 任务状态图标。 */
export const STATUS_ICONS = { idle: CircleDashed, running: LoaderCircle, waiting: CircleAlert, review: CheckCircle2, paused: Pause, done: CheckCircle2, cancelled: CircleX } satisfies Record<TaskColumn, unknown>;
export function taskColumn(task: Task, requests: readonly HumanRequest[] = []): TaskColumn {
  return taskViewStatus(task, requests);
}
export function taskLabel(task: Task, requests: readonly HumanRequest[] = []): string {
  if (task.status === 'cancelled') return task.forceCancellation ? '已取消 · 停止未核实' : '已取消';
  if (task.status === 'failed') return '执行失败';
  if (task.status === 'recovery') return '恢复待确认';
  if (task.status === 'queued') return '排队中';
  const pending = requests.filter((request) => request.taskId === task.taskId && request.status === 'pending');
  const request = pending.find((request) => request.kind === 'review') ?? pending[0];
  if (request) return ({ review: '审核中', clarification: '待澄清', recovery: '恢复待确认', authorization: '待授权' })[request.kind];
  if (task.executionTaskId && task.status === 'waiting' && task.executionProgress) {
    return ({ pending: '待处理', processing: '处理中', ready: '已处理，待核对', paused: '待继续' })[task.executionProgress];
  }
  return columnLabel(taskColumn(task, requests));
}
export function columnLabel(id: TaskColumn): string {
  return TASK_COLUMNS.find((column) => column.id === id)!.label;
}
export function matchesTask(task: Task, query: string, project: string, status: string, requests: readonly HumanRequest[]): boolean {
  const column = taskColumn(task, requests);
  return (project === 'all' || (task.projectId ?? 'daily') === project) && (status === 'all' || (status === 'unfinished' ? !['done', 'cancelled'].includes(column) : column === status)) && (!query.trim() || [task.title, task.goal, task.reason, task.nextStep, task.scope].join('\n').toLowerCase().includes(query.trim().toLowerCase()));
}
/** 任务页按行动优先分组：先给用户要处理的，再看正在执行的，然后是待开始，终态最后。 */
export const RADAR_GROUPS = [
  { id: 'attention', label: '需要你处理' }, { id: 'running', label: '执行中' },
  { id: 'upcoming', label: '待开始' }, { id: 'done', label: '已完成' },
] as const;
export type RadarGroup = typeof RADAR_GROUPS[number]['id'];
/**
 * 分组只依据服务端事实：仍有未确认停止的活跃运行一律算执行中，不因任务标签已是终态而归入已完成；
 * 待处理请求、审核中与执行失败/恢复核对交给用户；排队、阻塞与暂停都算待开始。
 */
export function radarGroup(task: Task, requests: readonly HumanRequest[], activeRun: boolean): RadarGroup {
  if (activeRun) return 'running';
  if (task.status === 'done' || task.status === 'cancelled') return 'done';
  if (taskViewStatus(task, requests) === 'review' || task.status === 'failed' || task.status === 'recovery') return 'attention';
  if (requests.some((request) => request.taskId === task.taskId && request.status === 'pending')) return 'attention';
  if (task.status === 'running' || (task.executionTaskId && task.executionProgress === 'processing')) return 'running';
  return 'upcoming';
}
