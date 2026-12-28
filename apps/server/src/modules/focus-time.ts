import type { FocusTimeStatistics } from '@multivac/contracts';
import { elapsed, type FocusRepository } from './focus-cycle.js';
import { shiftUsageDate, usageCalendar } from './usage/aggregate-usage.js';

type Boundary = Omit<FocusTimeStatistics['daily'][number], 'segments'>;

export function focusDays(serverNow: number, timeZone: string): Boundary[] {
  const calendar = usageCalendar(timeZone);
  const today = calendar.dateKey(serverNow);
  let from = calendar.midnight(shiftUsageDate(today, -29));
  return Array.from({ length: 30 }, (_, index) => {
    const date = shiftUsageDate(today, index - 29);
    const until = calendar.midnight(shiftUsageDate(date, 1));
    const day = { date, from, until };
    from = until;
    return day;
  });
}

export function aggregateFocusTime(
  { cycle, trackingStartedAt, closed }: ReturnType<FocusRepository['timeSource']>,
  boundaries: readonly Boundary[], serverNow: number, timeZone: string,
): FocusTimeStatistics {
  const daily: FocusTimeStatistics['daily'] = boundaries.map(day => ({ ...day, segments: [] }));
  const current = elapsed(cycle, trackingStartedAt, serverNow);
  // 系统时钟回拨会让时段重叠：按起点排序，后一段只计尚未统计的部分。
  const segments = [...closed, ...(current ? [current] : [])].sort((a, b) => a.startedAt - b.startedAt);
  let lastEnd = 0;
  for (const segment of segments) {
    const from = Math.max(segment.startedAt, lastEnd);
    if (from >= segment.endedAt) continue;
    lastEnd = segment.endedAt;
    for (const day of daily) {
      if (day.from >= segment.endedAt) break;
      const startedAt = Math.max(day.from, trackingStartedAt, from);
      const endedAt = Math.min(day.until, serverNow, segment.endedAt);
      if (startedAt < endedAt) day.segments.push({ phase: segment.phase, startedAt, endedAt });
    }
  }
  // 回拨后历史可能已覆盖到此刻之后，这段时间不再由当前阶段推进。
  const running = cycle.phase !== 'off' && trackingStartedAt <= serverNow && cycle.startedAt <= serverNow
    && lastEnd <= serverNow && serverNow < cycle.endsAt ? { phase: cycle.phase, endsAt: cycle.endsAt } : null;
  return { revision: cycle.revision, serverNow, trackingStartedAt, timeZone, daily, running };
}
