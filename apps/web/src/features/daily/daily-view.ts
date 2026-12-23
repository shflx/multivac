import { shiftDailyDate, type DailyDraft, type DailyItem, type DailyRef, type DailyWork } from '@multivac/contracts';

export type DailyProject = { projectId: string; name: string };
export const sortDaily = (a: DailyItem, b: DailyItem) => {
  if (a.time || b.time) return (a.time ?? '99:99').localeCompare(b.time ?? '99:99') || a.position - b.position;
  return Number(b.important) - Number(a.important) || a.position - b.position;
};

export function groupDaily<T extends string | null>(items: readonly DailyItem[], key: (item: DailyItem) => T): Map<T, DailyItem[]> {
  const groups = new Map<T, DailyItem[]>();
  for (const item of items) {
    const group = key(item);
    const rows = groups.get(group);
    if (rows) rows.push(item);
    else groups.set(group, [item]);
  }
  return groups;
}

export function dayLabel(date: string, today: string, weekday = true): string {
  const full = new Intl.DateTimeFormat('zh-CN', { timeZone: 'UTC', month: 'long', day: 'numeric', ...(weekday ? { weekday: 'short' } : {}) })
    .format(new Date(`${date}T00:00:00Z`));
  const prefix = date === today ? '今天' : date === shiftDailyDate(today, 1) ? '明天' : date === shiftDailyDate(today, -1) ? '昨天' : '';
  return prefix ? `${prefix} · ${full}` : full;
}

export function dailyDraft({ title, date, time, deadline, important, projectId, source, images }: DailyItem): DailyDraft {
  return { title, date, time, deadline, important, projectId, source, ...(images?.length ? { images } : {}) };
}

/** 只允许在已看过的便签内容未变时自动推进一次修订号。 */
export function memoConflictAction(base: DailyItem, current: DailyItem, retried: boolean) {
  if (base.id !== current.id) return 'stop';
  if (base.memo !== current.memo) return 'compare';
  return retried ? 'stop' : 'retry';
}

export const workKindLabel = { session: '会话', terminal: '终端', task: '任务' } as const;
export const workId = (work: DailyRef): string =>
  work.type === 'session' ? work.sessionId : work.type === 'terminal' ? work.terminalId : work.taskId;

/** 只取归属命令需要的标识，不把联查到的标题和状态写回服务端。 */
export function workRef(work: DailyRef): DailyRef {
  if (work.type === 'session') return { type: 'session', sessionId: work.sessionId };
  if (work.type === 'terminal') return { type: 'terminal', terminalId: work.terminalId };
  return { type: 'task', taskId: work.taskId };
}

/** 展示用的紧急度，顺序即优先级：等你 > 在跑 > 无法判定 > 其余。 */
export type WorkState = 'wait' | 'run' | 'unknown' | 'idle';
const urgency: Record<WorkState, number> = { wait: 0, run: 1, unknown: 2, idle: 3 };

export function workState(work: DailyWork): WorkState {
  if (work.attention) return 'wait';
  if (work.running) return 'run';
  return work.running === null ? 'unknown' : 'idle';
}

export const sortWork = (links: readonly DailyWork[]): DailyWork[] =>
  [...links].sort((a, b) => urgency[workState(a)] - urgency[workState(b)]);

/**
 * 一件事只显示最需要用户知道的一种状态。最高优先的一组只有一个能打开的对象时给出 target，点击直接打开；
 * 有多个时不替用户挑选，由界面展开逐项列表。
 */
export function summarizeWork(links: readonly DailyWork[]): { state: WorkState; label: string; target: DailyWork | null } {
  if (!links.length) return { state: 'idle', label: '没有关联', target: null };
  const state = workState(sortWork(links)[0]!);
  const top = links.filter(link => workState(link) === state);
  const only = top.length === 1 ? top[0]! : null;
  const label = state === 'wait' ? only?.label ?? `${top.length} 个等你`
    : state === 'run' ? 'AI 处理中'
      : state === 'unknown' ? '状态未知' : only?.label ?? '全部空闲';
  return { state, label, target: only?.openable ? only : null };
}

/** 多个关联时只说明由什么组成，状态统一由右侧表达。 */
export function workSummary(links: readonly DailyWork[]): string {
  return (['session', 'terminal', 'task'] as const)
    .map(type => [links.filter(link => link.type === type).length, workKindLabel[type]] as const)
    .filter(([count]) => count).map(([count, name]) => `${count} 个${name}`).join(' · ');
}

/** 等你处理的排在最前，其余保持原有顺序。 */
export function sortDoing(items: readonly DailyItem[], links: Readonly<Record<string, DailyWork[]>>): DailyItem[] {
  const waiting = (item: DailyItem) => Number(links[item.id]?.some(link => workState(link) === 'wait') ?? false);
  return [...items].sort((a, b) => waiting(b) - waiting(a) || a.position - b.position || (a.id < b.id ? -1 : 1));
}

/** 展示时统一加「在等：」，用户自己写了同样的开头就不重复。 */
export const parkReason = (text: string): string => text.trim().replace(/^(在等|等待|等)[:：]?\s*/u, '');
