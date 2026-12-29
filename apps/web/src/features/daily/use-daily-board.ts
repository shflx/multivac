import { useCallback, useEffect, useRef, useState } from 'react';
import { shiftDailyDate, type DailyItem, type DailyPage, type DailyUnassignedPage, type DailyWork, type WorkbenchEvent } from '@multivac/contracts';
import { sessionReadSnapshot, subscribeSessionReads } from '../assistant/session-read.js';
import { useOptionalWorkbenchEvents } from '../workbench/workbench-sync-provider.js';
import { dailyPage, dailyUnassigned } from './daily-api.js';

const PAGE_SIZE = 100;
const EVENT_DELAY_MS = 250;
const DONE_DAYS = 7;
const relevant = new Set<WorkbenchEvent['type']>([
  'workbench.connected', 'daily.changed', 'session.changed', 'task.changed', 'request.changed', 'terminal.changed',
]);

type Board = {
  today: DailyPage; later: DailyPage; parked: DailyPage; doneToday: DailyPage;
  done: { items: DailyItem[]; hasMore: boolean } | null;
  unassigned: Pick<DailyUnassignedPage, 'items' | 'targets'>;
  links: Record<string, DailyWork[]>; result: Record<string, string>;
};
const empty: DailyPage = { items: [], total: 0, nextOffset: null };
const initial: Board = { today: empty, later: empty, parked: empty, doneToday: empty, done: null,
  unassigned: { items: [], targets: [] }, links: {}, result: {} };

/** 逐页取完；翻页期间列表可能变化，按 ID 去重后以最后一页的总数为准。 */
async function readPages(read: (offset: number) => Promise<DailyPage>, maxPages = Infinity): Promise<DailyPage> {
  let result = await read(0);
  for (let page = 1; result.nextOffset !== null && page < maxPages; page++) {
    const next = await read(result.nextOffset);
    const seen = new Set(result.items.map(item => item.id));
    result = { ...next, items: [...result.items, ...next.items.filter(item => !seen.has(item.id))],
      links: { ...result.links, ...next.links }, result: { ...result.result, ...next.result } };
  }
  return result;
}

async function readUnassigned(zone: string, signal: AbortSignal): Promise<Board['unassigned']> {
  const items: DailyWork[] = [];
  for (let offset = 0; ;) {
    const page = await dailyUnassigned({ zone, offset, limit: PAGE_SIZE, reads: sessionReadSnapshot() }, signal);
    items.push(...page.items);
    if (page.nextOffset === null) return { items, targets: page.targets };
    offset = page.nextOffset;
  }
}

/**
 * 日常页的全部读取。desktop 为假时（远程或手机宽度）只读事项基础信息，不请求关联、状态和未归入。
 * withDone 为真才读完成历史；recentOnly 为宽屏右栏，先给最近 7 天，再按需续载更早的记录。
 */
export function useDailyBoard({ active, desktop, zone, today, withDone, recentOnly }: {
  active: boolean; desktop: boolean; zone: string; today: string; withDone: boolean; recentOnly: boolean;
}) {
  const [board, setBoard] = useState(initial);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [earlier, setEarlier] = useState(0);
  const loading = useRef(false);
  const timer = useRef(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);

  useEffect(() => {
    if (!active) return;
    // 依赖变化即中止上一轮；已经返回但属于旧条件的结果也不会写入。
    const controller = new AbortController();
    const { signal } = controller;
    const read = (view: Parameters<typeof dailyPage>[0], range: { sinceDay?: string; beforeDay?: string } = {}, maxPages?: number) =>
      readPages(offset => dailyPage(view, zone, offset, signal,
        { limit: PAGE_SIZE, ...range, ...(desktop ? { reads: sessionReadSnapshot() } : {}) }), maxPages);
    const readDone = async () => {
      if (!recentOnly) {
        const page = await read('done', {}, earlier + 1);
        return { ...page, hasMore: page.nextOffset !== null };
      }
      const day = shiftDailyDate(today, 1 - DONE_DAYS);
      const [recent, older] = await Promise.all([
        read('done', { sinceDay: day }), earlier ? read('done', { beforeDay: day }, earlier) : null,
      ]);
      return { items: [...recent.items, ...older?.items ?? []], links: { ...recent.links, ...older?.links },
        result: { ...recent.result, ...older?.result }, hasMore: older ? older.nextOffset !== null : !!recent.hasEarlier };
    };

    loading.current = true;
    let unassignedError = '';
    Promise.all([
      read('today'), read('later'), read('parked'), read('done-today'), withDone ? readDone() : null,
      // 未归入读不完整时不报虚假总数，但不影响事项本身的更新。
      desktop ? readUnassigned(zone, signal).catch((failure: Error) => { unassignedError = failure.message; return null; }) : null,
    ]).then(([today, later, parked, doneToday, done, unassigned]) => {
      if (signal.aborted) return;
      const pages = [done, doneToday, parked, later, today];
      setBoard(previous => ({
        today, later, parked, doneToday, done: done ?? previous.done,
        unassigned: unassigned ?? initial.unassigned,
        links: Object.assign({}, ...pages.map(page => page?.links)),
        result: Object.assign({}, ...pages.map(page => page?.result)),
      }));
      setLoaded(true);
      setError(unassignedError);
    }, (failure: Error) => { if (!signal.aborted) setError(failure.message); })
      .finally(() => { if (!signal.aborted) loading.current = false; });
    return () => { loading.current = false; controller.abort(); };
  }, [active, desktop, zone, today, withDone, recentOnly, earlier, revision]);

  // 事件只提示有变化。固定窗口合并，读取未结束时顺延，持续输出进展的会话不会让列表一直读不完。
  const invalidate = useCallback(() => {
    if (timer.current) return;
    const run = () => {
      if (loading.current) { timer.current = window.setTimeout(run, EVENT_DELAY_MS); return; }
      timer.current = 0;
      refresh();
    };
    timer.current = window.setTimeout(run, EVENT_DELAY_MS);
  }, [refresh]);
  useOptionalWorkbenchEvents(event => { if (active && relevant.has(event.type)) invalidate(); });
  useEffect(() => {
    if (!active) return;
    window.addEventListener('focus', invalidate);
    const unsubscribe = desktop ? subscribeSessionReads(invalidate) : null;
    return () => {
      window.removeEventListener('focus', invalidate);
      unsubscribe?.();
      window.clearTimeout(timer.current);
      timer.current = 0;
    };
  }, [active, desktop, invalidate]);

  // revalidate 用于定时对账：等当前读取结束再补读，慢网络下不会反复中止上一轮。
  return { board, loaded, error, refresh, revalidate: invalidate, showEarlier: () => setEarlier(value => value + 1) };
}
