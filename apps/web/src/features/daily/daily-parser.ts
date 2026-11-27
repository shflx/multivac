import { shiftDailyDate, type DailyDraft } from '@multivac/contracts';
import type { DailyProject } from './daily-view.js';

export type DailyToken = { start: number; end: number; kind: 'date' | 'time' | 'important' | 'projectId' | 'kind' };
const weekdays = '日一二三四五六';
const hourPattern = /^(?:(上午|早上|中午|下午|晚上)\s*)?(\d{1,2})(?:[:：](\d{2})|点(?:(\d{1,2})分?|半)?)(?=\s|$|[!！#])/u;

export function parseDaily(text: string, today: string, defaultDate: string | null, projects: readonly DailyProject[]) {
  const item: DailyDraft = { title: '', kind: 'item', date: defaultDate, time: null, deadline: null, important: false, projectId: null, source: null };
  const tokens: DailyToken[] = [];
  function add(start: number, token: string, kind: DailyToken['kind']) {
    tokens.push({ start, end: start + token.length, kind });
  }

  const bug = /^(\s*)(bug[:：])\s*/iu.exec(text);
  if (bug) { item.kind = 'bug'; add(bug[1]!.length, bug[2]!, 'kind'); }
  for (const match of text.matchAll(/(?:^|\s)(#[^\s!！#]+)/gu)) {
    const tag = match[1]!;
    const matches = projects.filter(project => project.name.toLowerCase() === tag.slice(1).toLowerCase());
    if (matches.length !== 1) continue;
    item.projectId = matches[0]!.projectId;
    add(match.index + match[0].length - tag.length, tag, 'projectId');
    break;
  }
  for (const match of text.matchAll(/(?:^|\s)([!！])(?=\s|$)/gu)) {
    item.important = true;
    add(match.index + match[0].length - 1, match[1]!, 'important');
  }

  for (const match of text.matchAll(/(?:^|\s|^\s*bug[:：])(?=\S)/giu)) {
    let start = match.index + match[0].length;
    const day = /^(今天|明天|后天|周[日天一二三四五六])(?=\s|$|\d|上午|早上|中午|下午|晚上)/u.exec(text.slice(start));
    if (day && !tokens.some(token => token.kind === 'date')) {
      const label = day[0];
      const weekday = weekdays.indexOf(label.slice(1).replace('天', '日'));
      const current = new Date(`${today}T00:00:00Z`).getUTCDay();
      const delta = label.startsWith('周') ? (weekday - current + 7) % 7 : ['今天', '明天', '后天'].indexOf(label);
      item.date = shiftDailyDate(today, delta);
      add(start, label, 'date');
      start += label.length + (text.slice(start + label.length).match(/^\s*/u)?.[0].length ?? 0);
    }
    if (item.time) continue;
    const hour = hourPattern.exec(text.slice(start));
    if (!hour) continue;
    const period = hour[1];
    let h = Number(hour[2]);
    const m = Number(hour[3] ?? hour[4] ?? (hour[0].endsWith('半') ? '30' : '0'));
    if (h > 23 || m > 59 || period && (h < 1 || h > 12)) continue;
    if (period === '下午' || period === '晚上' || period === '中午') h = h % 12 + 12;
    else if (period && h === 12) h = 0;
    item.time = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    item.date ??= today;
    add(start, hour[0], 'time');
  }
  tokens.sort((a, b) => a.start - b.start);
  let cursor = 0;
  for (const token of tokens) {
    item.title += text.slice(cursor, token.start);
    cursor = token.end;
  }
  item.title = (item.title + text.slice(cursor)).replace(/[\t ]{2,}/gu, ' ').trim();
  return { item, tokens };
}

export const dailyPasteThreshold = 180;
export function parseDailyLines(text: string, today: string, date: string | null, projects: readonly DailyProject[], sourceLabel = '手动粘贴'): DailyDraft[] {
  return text.split(/\r?\n/u).map(line => line.trim()).filter(Boolean).map(line => {
    const { item } = parseDaily(line, today, date, projects);
    return { ...item, title: item.title || line, source: { label: sourceLabel, quote: line } };
  });
}
