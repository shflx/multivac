import { shiftDailyDate, type DailyDraft, type DailyItem } from '@multivac/contracts';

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

export function dailyDraft({ title, kind, date, time, deadline, important, projectId, source, images }: DailyItem): DailyDraft {
  return { title, kind, date, time, deadline, important, projectId, source, ...(images?.length ? { images } : {}) };
}

/** 只允许在已看过的便签内容未变时自动推进一次修订号。 */
export function memoConflictAction(base: DailyItem, current: DailyItem, retried: boolean) {
  if (base.id !== current.id) return 'stop';
  if (base.memo !== current.memo) return 'compare';
  return retried ? 'stop' : 'retry';
}
