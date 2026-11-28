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

export function carryLabel(date: string | null, today: string): string {
  if (!date || date >= today) return '';
  const days = Math.round((Date.parse(today) - Date.parse(date)) / 86400000);
  return days === 1 ? '昨天留下' : `${days} 天前留下`;
}

export function dailyDraft({ title, kind, date, time, deadline, important, projectId, source, images }: DailyItem): DailyDraft {
  return { title, kind, date, time, deadline, important, projectId, source, ...(images?.length ? { images } : {}) };
}
