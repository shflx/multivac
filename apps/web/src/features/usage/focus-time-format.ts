import type { FocusDay } from '../focus-cycle/focus-time-store.js';

const HOUR = 3_600_000;
const QUARTER = HOUR / 4;
const formatters = new Map<string, Intl.DateTimeFormat>();

function format(at: number, timeZone: string, offset = false): string {
  const key = `${timeZone} ${offset}`;
  let formatter = formatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-GB', { timeZone, ...(offset ? { timeZoneName: 'shortOffset' } : { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) });
    formatters.set(key, formatter);
  }
  return offset ? formatter.formatToParts(at).find(part => part.type === 'timeZoneName')!.value.replace('GMT', 'UTC') : formatter.format(at);
}

export function dayName(date: string): string {
  const [, month, day] = date.split('-').map(Number);
  return `${month}月${day}日`;
}
export function dayTitle(date: string, today: boolean): string {
  return `${dayName(date)} 周${'日一二三四五六'[new Date(`${date}T00:00:00Z`).getUTCDay()]}${today ? ' · 今天' : ''}`;
}

/** 当日钟点；日末写 24:00，夏令时回拨造成的重复钟点附带 UTC 偏移以便区分。 */
export function clockText(at: number, { from, until }: Pick<FocusDay, 'from' | 'until'>, timeZone: string): string {
  if (at === until) return '24:00';
  const text = format(at, timeZone);
  const repeated = until - from > 24 * HOUR && [HOUR / 2, HOUR].some(shift => format(at - shift, timeZone) === text || format(at + shift, timeZone) === text);
  return repeated ? `${text} ${format(at, timeZone, true)}` : text;
}

/** 每 3 小时一个本地钟点刻度；切换日不存在的钟点跳过，重复的只标第一次。minor 在窄宽度下隐藏。 */
export function dayTicks(from: number, until: number, timeZone: string): { at: number; label: string; minor: boolean }[] {
  const ticks = [{ at: from, label: format(from, timeZone), minor: false }];
  for (let at = from + QUARTER; at < until; at += QUARTER) {
    const label = format(at, timeZone), hour = Number(label.slice(0, 2));
    if (label.endsWith(':00') && hour % 3 === 0 && !ticks.some(tick => tick.label === label)) ticks.push({ at, label, minor: hour % 6 !== 0 });
  }
  return [...ticks, { at: until, label: '24:00', minor: false }];
}
