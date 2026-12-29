import { taskViewStatus, type Task, type HumanRequest, type TaskRelationSummary } from '@multivac/contracts';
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
/** 分组标题已经说明的常规状态，列表行内不再重复。 */
const ROUTINE_LABELS = new Set(['未开始', '执行中', '处理中', '已完成']);
/** 状态文字与色调：列表标签、详情胶囊与关系行共用，保证同一任务处处一致。 */
export function taskStatusView(task: Task, requests: readonly HumanRequest[] = [], relation?: TaskRelationSummary): { label: string; tone: string; exceptional: boolean } {
  // 前置任务未满足的排队任务不是在等资源，单独说明为被阻塞。
  const blocked = task.status === 'queued' && !!relation && relation.dependencies.done < relation.dependencies.total;
  const label = blocked ? '被阻塞' : taskLabel(task, requests);
  const tone = blocked ? 'waiting' : task.status === 'queued' ? 'queued'
    : ['failed', 'recovery'].includes(task.status) ? 'waiting danger' : taskColumn(task, requests);
  return { label, tone, exceptional: !ROUTINE_LABELS.has(label) };
}
/** 列表摘要只取一行纯文本：去掉 Markdown 标记，保留文字内容。 */
export function plainSummary(markdown: string): string {
  return markdown
    .replace(/^\s*(?:```|~~~).*$/gmu, '')
    .replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/gmu, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/(\*\*|__|~~|`)(.+?)\1/gu, '$2')
    .replace(/(^|[^\w*])\*([^*\s][^*]*)\*(?!\w)/gu, '$1$2')
    .replace(/\s+/gu, ' ')
    .trim();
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
