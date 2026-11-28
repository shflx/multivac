import { shiftDailyDate, type DailyDraft } from '@multivac/contracts';
import type { DailyProject } from './daily-view.js';

export type DailyToken = { start: number; end: number; kind: 'date' | 'time' | 'important' | 'projectId' | 'kind' };
const weekdays = '日一二三四五六';
const hourPattern = /^(?:(上午|早上|中午|下午|晚上)\s*)?(\d{1,2})(?:[:：](\d{2})|点(?:(\d{1,2})分?|半)?)(?=\s|$|[!！#＃])/u;

export function suggestDailyProjects(text: string, caret: number, projects: readonly DailyProject[]) {
  const fragment = /(?:^|\s)[#＃]([^\s#＃!！]*)$/u.exec(text.slice(0, caret));
  if (!fragment) return null;
  const keyword = fragment[1]!;
  const query = keyword.toLowerCase();
  const start = caret - keyword.length - 1;
  const suffix = /^[^\s#＃!！]*/u.exec(text.slice(caret))![0];
  const matches = projects.filter(project => project.name.toLowerCase().includes(query));
  const startsWithQuery = (project: DailyProject) => project.name.toLowerCase().startsWith(query);
  // 先显示前缀匹配，再显示名称中包含关键词的项目，同组沿用项目列表顺序。
  const options = [...matches.filter(startsWithQuery), ...matches.filter(project => !startsWithQuery(project))].slice(0, 6);
  return { start, end: caret + suffix.length, options };
}

export function parseDaily(text: string, today: string, defaultDate: string | null, projects: readonly DailyProject[]) {
  const item: DailyDraft = { title: '', kind: 'item', date: defaultDate, time: null, deadline: null, important: false, projectId: null, source: null };
  const tokens: DailyToken[] = [];
  function add(start: number, token: string, kind: DailyToken['kind']) {
    tokens.push({ start, end: start + token.length, kind });
  }

  const development = /^(\s*)(dev[:：])\s*/iu.exec(text);
  if (development) { item.kind = 'bug'; add(development[1]!.length, development[2]!, 'kind'); }
  for (const match of text.matchAll(/(?:^|\s)[#＃]/gu)) {
    const start = match.index + match[0].length - 1;
    const remaining = text.slice(start + 1).toLowerCase();
    const matches = projects.filter(({ name }) => remaining.startsWith(name.toLowerCase()) && /^(?:[\s!！#＃]|$)/u.test(remaining.slice(name.length)))
      .sort((a, b) => b.name.length - a.name.length);
    const project = matches[0];
    if (!project || matches[1]?.name.length === project.name.length) continue;
    item.projectId = project.projectId;
    add(start, text.slice(start, start + project.name.length + 1), 'projectId');
    break;
  }
  // 项目名称可能含有类似时间或重点的文字。
  const insideProject = (start: number) => tokens.some(token => token.kind === 'projectId' && token.start <= start && start < token.end);
  for (const match of text.matchAll(/(?:^|\s)([!！])(?=\s|$)/gu)) {
    const start = match.index + match[0].length - 1;
    if (insideProject(start)) continue;
    item.important = true;
    add(start, match[1]!, 'important');
  }

  for (const match of text.matchAll(/(?:^\s*dev[:：]|^|\s)(?=\S)/giu)) {
    let start = match.index + match[0].length;
    if (insideProject(start)) continue;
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
  const parts = [];
  let cursor = 0;
  for (const token of tokens) {
    parts.push(text.slice(cursor, token.start).trim());
    cursor = token.end;
  }
  item.title = [...parts, text.slice(cursor).trim()].filter(Boolean).join(' ');
  return { item, tokens };
}

export const dailyPasteThreshold = 180;
export function parseDailyLines(text: string, today: string, date: string | null, projects: readonly DailyProject[], sourceLabel = '手动粘贴'): DailyDraft[] {
  return text.split(/\r?\n/u).map(line => line.trim()).filter(Boolean).map(line => {
    const { item } = parseDaily(line, today, date, projects);
    return { ...item, title: item.title || line, source: { label: sourceLabel, quote: line } };
  });
}
