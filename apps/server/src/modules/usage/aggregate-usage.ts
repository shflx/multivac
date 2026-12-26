import { GLOBAL_ASSISTANT_SESSION_ID } from '@multivac/contracts';
import type { UsageDays, UsageDaily, UsageGroup, UsageStatistics, UsageTotals } from '@multivac/contracts';
import type { UsageRecord } from './model-usage.js';

const empty = (): UsageTotals => ({ input: 0, cacheRead: 0, output: 0, total: 0, requests: 0, measuredRequests: 0, missingRequests: 0, cacheHitRate: null });
const sourceLabels = { multivac: 'Multivac 协调', session: '会话', task: '任务执行', subagent: '子智能体', unknown: '未知来源' };
const add = (sum: UsageTotals, record: UsageRecord) => {
  sum.requests++;
  // 请求数包含失败、取消和待返回；只有成功结束却没有有效用量才计缺失。
  // 在查询时判断，已有账本（包括重启遗留的 pending）与新调用使用同一口径。
  if (!record.tokens) {
    if (record.outcome === 'succeeded') sum.missingRequests++;
    return;
  }
  sum.measuredRequests++;
  for (const field of ['input', 'cacheRead', 'output', 'total'] as const) {
    sum[field] += record.tokens[field];
    if (!Number.isSafeInteger(sum[field])) throw new Error('用量累计超出安全整数范围');
  }
  const prompt = sum.input + sum.cacheRead;
  sum.cacheHitRate = prompt > 0 ? sum.cacheRead / prompt : null;
};
export function shiftUsageDate(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

const DAY_MS = 24 * 60 * 60 * 1000;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const calendarFormatters = new Map<string, { format: Intl.DateTimeFormat; directIso: boolean }>();

function cachedFormatter(timeZone: string): { format: Intl.DateTimeFormat; directIso: boolean } {
  const existing = calendarFormatters.get(timeZone);
  if (existing) return existing;
  const format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const directIso = ISO_DATE_PATTERN.test(format.format(new Date(0)));
  if (calendarFormatters.size >= 64) {
    const oldest = calendarFormatters.keys().next().value;
    if (oldest !== undefined) calendarFormatters.delete(oldest);
  }
  const entry = { format, directIso };
  calendarFormatters.set(timeZone, entry);
  return entry;
}

/** 使用日历日而非24小时窗口；二分寻找该IANA时区日期首次出现的时刻，兼容DST。 */
export function usageCalendar(timeZone: string) {
  const { format, directIso } = cachedFormatter(timeZone);
  const dateKey = (time: number): string => {
    if (directIso) return format.format(new Date(time));
    const parts = format.formatToParts(new Date(time));
    const part = (kind: string) => parts.find(item => item.type === kind)!.value;
    return `${part('year')}-${part('month')}-${part('day')}`;
  };
  const midnight = (key: string): number => {
    const center = Date.parse(`${key}T00:00:00.000Z`);
    let low = center - 36 * 60 * 60 * 1000, high = center + 36 * 60 * 60 * 1000;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (dateKey(middle) < key) low = middle + 1; else high = middle;
    }
    return low;
  };
  return { dateKey, midnight };
}

/** 预先计算连续日历日的精确午夜边界（含 DST 跳变），将逐条记录的时区格式化降为整数比较。 */
function computeDayBoundaries(dates: readonly string[], calendar: ReturnType<typeof usageCalendar>): number[] {
  const boundaries = new Array<number>(dates.length + 1);
  boundaries[0] = calendar.midnight(dates[0]!);
  for (let index = 1; index < dates.length; index += 1) {
    const prevKey = dates[index - 1]!;
    const key = dates[index]!;
    const expected = boundaries[index - 1]! + DAY_MS;
    if (calendar.dateKey(expected) === key && calendar.dateKey(expected - 1) === prevKey) {
      boundaries[index] = expected;
    } else {
      boundaries[index] = calendar.midnight(key);
    }
  }
  const lastKey = dates[dates.length - 1]!;
  const nextKey = shiftUsageDate(lastKey, 1);
  const expectedEnd = boundaries[dates.length - 1]! + DAY_MS;
  if (calendar.dateKey(expectedEnd) === nextKey && calendar.dateKey(expectedEnd - 1) === lastKey) {
    boundaries[dates.length] = expectedEnd;
  } else {
    boundaries[dates.length] = calendar.midnight(nextKey);
  }
  return boundaries;
}

function findDayIndex(boundaries: readonly number[], timestamp: number): number {
  const count = boundaries.length - 1;
  if (timestamp < boundaries[0]! || timestamp >= boundaries[count]!) return -1;
  let low = 0;
  let high = count - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (timestamp < boundaries[mid]!) high = mid - 1;
    else if (timestamp >= boundaries[mid + 1]!) low = mid + 1;
    else return mid;
  }
  return -1;
}

/**
 * 子智能体是父级的一次工具调用：统计时归入父会话，来源随父级记为全局、会话或任务执行。
 * 账本仍保留子智能体自身的会话与运行 ID，委派卡片据此读取单次消耗。
 */
function ownedByParent(record: UsageRecord): UsageRecord {
  if (!record.parentSessionId) return record;
  if (record.parentSessionId === GLOBAL_ASSISTANT_SESSION_ID) return { ...record, sessionId: record.parentSessionId, sessionTitle: 'Multivac', source: 'multivac' };
  return { ...record, sessionId: record.parentSessionId, sessionTitle: '未知会话', source: record.taskRunId ? 'task' : 'session' };
}

export interface AggregateUsageOptions {
  days: UsageDays;
  timeZone: string;
  now: string;
  collectionStartedAt: string | null;
  collectionReliable: boolean;
  warnings?: string[];
  sessionTitle?: (id: string) => string | undefined;
}

export function aggregateUsage(records: readonly UsageRecord[], options: AggregateUsageOptions): UsageStatistics {
  const { days, timeZone, now } = options;
  const at = Date.parse(now);
  if (!Number.isFinite(at)) throw new Error('无效统计时刻');
  const calendar = usageCalendar(timeZone);
  const endDate = calendar.dateKey(at), startDate = shiftUsageDate(endDate, 1 - days);
  const previousStart = shiftUsageDate(startDate, -days);
  const dates = Array.from({ length: days * 2 }, (_, index) => shiftUsageDate(previousStart, index));
  const dayBoundaries = computeDayBoundaries(dates, calendar);
  const dayTotals = dates.map(() => empty());
  const current: UsageRecord[] = [], previousRecords: UsageRecord[] = [];
  const collectionAt = options.collectionStartedAt === null ? Infinity : Date.parse(options.collectionStartedAt);
  if (Number.isNaN(collectionAt)) throw new Error('无效采集时间');
  let lastDayIndex = 0;
  for (const record of records) {
    const timestamp = Date.parse(record.startedAt);
    if (!Number.isFinite(timestamp)) throw new Error('无效调用时间');
    if (timestamp < collectionAt || timestamp > at) continue;
    let dayIndex: number;
    if (timestamp >= dayBoundaries[lastDayIndex]! && timestamp < dayBoundaries[lastDayIndex + 1]!) {
      dayIndex = lastDayIndex;
    } else if (lastDayIndex + 1 < dates.length && timestamp >= dayBoundaries[lastDayIndex + 1]! && timestamp < dayBoundaries[lastDayIndex + 2]!) {
      dayIndex = lastDayIndex + 1;
      lastDayIndex = dayIndex;
    } else {
      dayIndex = findDayIndex(dayBoundaries, timestamp);
      if (dayIndex < 0) continue;
      lastDayIndex = dayIndex;
    }
    add(dayTotals[dayIndex]!, record);
    (dayIndex >= days ? current : previousRecords).push(record);
  }
  // 没有新调用的日期正常显示零，采集启用时间只用于计算日均和可比较周期。
  const daily: UsageDaily[] = dates.slice(days).map((date, idx) => ({ date, ...dayTotals[days + idx]! }));
  const collectionDate = Number.isFinite(collectionAt) ? calendar.dateKey(collectionAt) : null;
  const statisticsDays = collectionAt <= at && collectionDate ? daily.filter(day => day.date >= collectionDate).length : 0;
  const summarize = (items: readonly UsageRecord[]) => { const sum = empty(); for (const record of items) add(sum, record); return sum; };
  const summary = summarize(current), previous = summarize(previousRecords);
  const group = (dimension: 'model' | 'project' | 'source' | 'session'): UsageGroup[] => {
    const groups = new Map<string, UsageGroup>();
    const sessionContext = dimension === 'session' ? new Map<string, { projects: Map<string, string>; sources: Set<string> }>() : undefined;
    for (const raw of current) {
      const record = ownedByParent(raw);
      const key = dimension === 'model' ? JSON.stringify([record.provider, record.modelId])
        : dimension === 'project' ? !record.projectKnown ? 'unknown' : record.projectId === null ? 'none' : `project:${record.projectId}`
        : dimension === 'source' ? record.source : record.sessionId;
      let item = groups.get(key);
      if (!item) {
        const label = dimension === 'model' ? `${record.provider ?? '未知提供方'} / ${record.modelId ?? '未知模型'}`
          : dimension === 'project' ? !record.projectKnown ? '未知项目归属' : record.projectId === null ? '日常（无项目）' : record.projectName ?? record.projectId
          : dimension === 'source' ? sourceLabels[record.source] : record.sessionTitle;
        item = { key, label, share: null, ...empty() };
        groups.set(key, item);
      }
      add(item, record);
      if (sessionContext) {
        let context = sessionContext.get(key);
        if (!context) {
          context = { projects: new Map<string, string>(), sources: new Set<string>() };
          sessionContext.set(key, context);
        }
        const projectKey = !record.projectKnown ? 'unknown' : record.projectId === null ? 'none' : `project:${record.projectId}`;
        context.projects.set(projectKey, !record.projectKnown ? '未知项目归属' : record.projectId === null ? '日常（无项目）' : record.projectName ?? record.projectId);
        context.sources.add(sourceLabels[record.source]);
      }
    }
    return [...groups.values()].map(item => {
      const context = sessionContext?.get(item.key);
      return { ...item, share: summary.total > 0 ? item.total / summary.total : null,
        ...(context ? { description: `${context.projects.size === 1 ? [...context.projects.values()][0] : '多个项目归属'} · ${context.sources.size === 1 ? [...context.sources][0] : '多个来源'}` } : {}) };
    })
      .sort((a, b) => b.total - a.total || a.key.localeCompare(b.key));
  };
  const topSessions = group('session')
    .filter(item => item.measuredRequests > 0)
    .slice(0, 5)
    .map(item => {
      const resolved = options.sessionTitle?.(item.key);
      return resolved !== undefined ? { ...item, label: resolved } : item;
    });
  const warnings = [...(options.warnings ?? [])];
  if (summary.missingRequests) warnings.push(`有 ${summary.missingRequests} 次请求未返回可确认的用量。`);
  const currentReliable = options.collectionReliable && summary.missingRequests === 0;
  const previousComparable = collectionAt <= dayBoundaries[0]! && previous.missingRequests === 0;
  return { days, timeZone, generatedAt: now, startDate, endDate, summary, previous, statisticsDays,
    delta: currentReliable && previousComparable && previous.total > 0 ? (summary.total - previous.total) / previous.total : null,
    dailyAverage: currentReliable ? statisticsDays > 0 ? summary.total / statisticsDays : 0 : null,
    daily, distributions: { model: group('model'), project: group('project'), source: group('source') },
    topSessions,
    warnings: [...new Set(warnings)] };
}
