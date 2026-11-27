import { useEffect, useRef, useState, type DragEvent } from 'react';
import { dailyDate, shiftDailyDate, type DailyItem, type DailyPreviewInput, type DailyView } from '@multivac/contracts';
import { projectsOf } from '../projects/project-directories.js';
import { useWorkspaces } from '../workspace/workspace-sessions-provider.js';
import { dailyCommand, dailyPage } from './daily-api.js';
import { DailyPreviewDialog } from './daily-preview.js';
import { DailyBugs } from './daily-bugs.js';
import { DailyEntry } from './daily-entry.js';
import { DailyRow, type DailyMutate } from './daily-row.js';
import { dayLabel, groupDaily, sortDaily } from './daily-view.js';
import './daily.css';

const tabs = { today: '今天', later: '之后', done: '已完成' } as const;
const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
const zoneNow = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const clockNow = () => ({ now: new Date(), zone: zoneNow() });

type Page = Awaited<ReturnType<typeof dailyPage>>;
const empty: Page = { items: [], total: 0, nextOffset: null };

async function readView(view: DailyView, zone: string, signal: AbortSignal, doneLimit: number): Promise<Page> {
  let result = await dailyPage(view, zone, 0, signal);
  for (let page = 1; result.nextOffset !== null && (view !== 'done' || page < doneLimit); page++) {
    const next = await dailyPage(view, zone, result.nextOffset, signal);
    result = { ...next, items: [...result.items, ...next.items] };
  }
  return result;
}

export function DailyApp({ active, onOpenTask }: { active: boolean; onOpenTask: (id: string) => void }) {
  const [preview, setPreview] = useState<DailyPreviewInput | null>(null);
  const [view, setView] = useState<keyof typeof tabs>('today');
  const [clock, setClock] = useState(clockNow);
  const [pages, setPages] = useState({ today: empty, later: empty, done: empty, 'done-today': empty, bugs: empty });
  const [doneLimit, setDoneLimit] = useState(1);
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const drag = useRef<DailyItem | null>(null);
  const { workspaces, ensureLoaded } = useWorkspaces();
  const projects = projectsOf(workspaces);
  const { now, zone } = clock;
  const today = dailyDate(now, zone);
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);

  useEffect(() => {
    if (!active) return;
    const tick = () => setClock(clockNow());
    tick();
    const interval = window.setInterval(tick, 1000);
    window.addEventListener('focus', tick);
    document.addEventListener('visibilitychange', tick);
    void ensureLoaded().catch(() => {});
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', tick);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [active, ensureLoaded]);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const load = (view: DailyView) => readView(view, zone, controller.signal, doneLimit);
    Promise.all([load('today'), load('later'), load('done-today'), load('bugs'), view === 'done' ? load('done') : Promise.resolve(empty)])
      .then(([today, later, finishedToday, bugs, done]) => {
        if (!controller.signal.aborted) {
          setPages({ today, later, done, 'done-today': finishedToday, bugs });
          setLoaded(true);
        }
      }, (error: Error) => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [active, view, zone, today, refresh, doneLimit]);

  const mutate: DailyMutate = async command => {
    setError('');
    try { await dailyCommand(command); return true; }
    catch (error) { setError(error instanceof Error ? error.message : String(error)); return false; }
    finally { setRefresh(value => value + 1); }
  };

  function startDrag(event: DragEvent, item: DailyItem) {
    drag.current = item;
    event.dataTransfer.setData('application/x-multivac-daily', item.id);
    event.dataTransfer.effectAllowed = 'move';
  }
  function drop(event: DragEvent, date: string | null | undefined, beforeId: string | null = null) {
    const item = drag.current;
    if (!item || item.id !== event.dataTransfer.getData('application/x-multivac-daily')) return;
    event.preventDefault();
    event.stopPropagation();
    drag.current = null;
    if (item.id !== beforeId) void mutate({ kind: 'sort', id: item.id, revision: item.revision, commandId: crypto.randomUUID(), ...(date !== undefined ? { date } : {}), beforeId });
  }

  const row = (item: DailyItem, options: { carry?: boolean; draggable?: boolean; soon?: number | undefined } = {}) => <DailyRow
    key={item.id} item={item} today={today} projects={projects} mutate={mutate} onOpenTask={onOpenTask} {...options}
    {...(options.draggable ? { onDrag: startDrag, onDrop: (event: DragEvent, target: DailyItem) => drop(event, view === 'today' ? undefined : target.date, target.id) } : {})} />;
  const sorted = [...pages.today.items].sort(sortDaily);
  const timed = sorted.filter(item => item.time !== null);
  const anytime = sorted.filter(item => item.time === null);
  const coming = timed.findIndex(item => item.time! >= time);
  const nowLine = <div className="daily-now"><span>现在 {time}</span></div>;
  const later = groupDaily(pages.later.items, item => item.date);
  const tomorrow = shiftDailyDate(today, 1);
  if (!later.has(tomorrow)) later.set(tomorrow, []);
  if (!later.has(null)) later.set(null, []);

  return <div className="daily-layout">
    <section className="daily-main">
      <header className="daily-heading"><h2>{tabs[view]}</h2>{view === 'today' && <small>{dayLabel(today, today).split(' · ')[1]}</small>}
        <nav aria-label="日常视图">
          {Object.entries(tabs).map(([id, label]) => <button type="button" key={id} aria-pressed={view === id}
            onClick={() => setView(id as typeof view)}>{label}{id !== 'done' && <b>{pages[id as 'today' | 'later'].total}</b>}</button>)}
        </nav>
      </header>
      <div className="daily-list">
        {error && <p role="alert">{error} <button type="button" onClick={() => { setError(''); setRefresh(value => value + 1); }}>刷新</button></p>}
        {!loaded && !error && <p role="status">正在读取事项…</p>}
        {view !== 'done' && <DailyEntry today={today} date={view === 'today' ? today : null} projects={projects} mutate={mutate}
          onSplit={text => setPreview({ text, zone, fallbackDate: view === 'today' ? today : null })} />}
        {loaded && view === 'today' && <>
          <h3 className="daily-group">有时间 <small>{timed.length} · 按时间排列</small></h3>
          {timed.map((item, index) => <div key={item.id}>{index === coming && nowLine}{row(item, {
            carry: true, soon: index === coming ? minutes(item.time!) - minutes(time) : undefined,
          })}</div>)}
          {coming < 0 && nowLine}
          <h3 className="daily-group">随时 <small>{anytime.length} · 重点在前</small></h3>
          {anytime.map(item => row(item, { carry: true, draggable: true }))}
          <details className="daily-done-today"><summary>已完成 <small>{pages['done-today'].total} · 今天完成的事项</small></summary>
            {pages['done-today'].items.map(item => row(item))}
          </details>
        </>}
        {loaded && view === 'later' && <>
          <p className="daily-hint">到了那一天，事项自动进入「今天」。拖动可改日期。</p>
          {[...later.keys()].sort((a, b) => (a ?? '9999').localeCompare(b ?? '9999')).map(date => {
            const items = later.get(date)!.sort(sortDaily);
            return <section className="daily-drop-group" key={date ?? 'unscheduled'} aria-label={date ? dayLabel(date, today) : '有空再说'}
              onDragOver={event => event.preventDefault()} onDrop={event => drop(event, date)}>
              <h3 className="daily-group">{date ? dayLabel(date, today) : '有空再说'} <small>{items.length}{!date && ' · 没有日期'}</small></h3>
              {items.map(item => row(item, { draggable: true }))}
            </section>;
          })}
        </>}
        {loaded && view === 'done' && <>
          {!pages.done.total && <p className="daily-hint">暂无已完成事项</p>}
          {[...groupDaily(pages.done.items, item => dailyDate(new Date(item.completedAt!), zone))].map(([date, items]) => <section key={date}>
            <h3 className="daily-group">{dayLabel(date, today, false)} <small>{items.length}</small></h3>{items.map(item => row(item))}
          </section>)}
          {pages.done.nextOffset !== null && <button className="daily-more" type="button" onClick={() => setDoneLimit(value => value + 1)}>查看更早事项</button>}
        </>}
      </div>
    </section>
    <DailyBugs items={pages.bugs.items} projects={projects} today={today} zone={zone} active={active} onChange={() => setRefresh(value => value + 1)} />
    {active && preview && <DailyPreviewDialog input={preview} today={today} projects={projects} mutate={mutate} onClose={() => setPreview(null)} />}
  </div>;
}
