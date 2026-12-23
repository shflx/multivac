import { useEffect, useLayoutEffect, useRef, useState, type DragEvent } from 'react';
import { ChevronRight } from 'lucide-react';
import { dailyDate, type DailyItem, type DailyOpenSession, type DailyView, type WorkspaceSession } from '@multivac/contracts';
import { newCommandId } from '../../data/command-id.js';
import { useNarrowViewport } from '../../app/narrow-viewport.js';
import { useConfirm } from '../../components/confirm-card.js';
import { PageSkeleton } from '../../components/page-skeleton.js';
import { useRemoteConversation } from '../assistant/remote-context.js';
import { projectsOf } from '../projects/project-directories.js';
import { useOptionalWorkspaces } from '../workspace/workspace-sessions-provider.js';
import { DailyConflict, DailyConfirmationRequired, dailyCommand, dailyPage, dailyProjects, openDailySession } from './daily-api.js';
import { seedImageDraft } from '../assistant/image-draft.js';
import { ConvertPanel } from './daily-convert.js';
import { DailyEntry } from './daily-entry.js';
import { DailyRow, type DailyMutate } from './daily-row.js';
import { dayLabel, groupDaily, sortDaily, type DailyProject } from './daily-view.js';
import './daily.css';

const tabs = [
  ['today', '今天'],
  ['later', '之后'],
  ['done', '已完成'],
] as const;

type DailyTabId = (typeof tabs)[number][0];
const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
const zoneNow = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const clockNow = () => ({ now: new Date(), zone: zoneNow() });

type Page = Awaited<ReturnType<typeof dailyPage>>;
const empty: Page = { items: [], total: 0, nextOffset: null };

async function readView(view: DailyView, zone: string, signal: AbortSignal, doneLimit: number): Promise<Page> {
  let result = await dailyPage(view, zone, 0, signal);
  for (let page = 1; result.nextOffset !== null && (view !== 'done' || page < doneLimit); page++) {
    const next = await dailyPage(view, zone, result.nextOffset, signal);
    result = { ...next, ...(next.links ? { links: { ...result.links, ...next.links } } : {}), items: [...result.items, ...next.items] };
  }
  return result;
}

export function DailyApp({ active, onOpenTask, onOpenSession, onOpenLinkedSession }: {
  onOpenLinkedSession?: (id: string, archived: boolean) => void;
  active: boolean; onOpenTask?: (id: string) => void; onOpenSession?: (session: WorkspaceSession) => Promise<boolean>;
}) {
  const confirm = useConfirm();
  const narrow = useNarrowViewport();
  const remote = useRemoteConversation();
  const [view, setView] = useState<DailyTabId>('today');
  const [clock, setClock] = useState(clockNow);
  const [pages, setPages] = useState({ today: empty, later: empty, done: null as Page | null, 'done-today': empty });
  const [selected, setSelected] = useState<DailyItem | null>(null);
  const [doneLimit, setDoneLimit] = useState(1);
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [openingSession, setOpeningSession] = useState(false);
  const navigationVersion = useRef(0);
  useLayoutEffect(() => () => { navigationVersion.current++; }, [active]);
  const drag = useRef<DailyItem | null>(null);
  const { workspaces, ensureLoaded } = useOptionalWorkspaces();
  const [remoteProjects, setRemoteProjects] = useState<readonly DailyProject[]>([]);
  const projects = remote ? remoteProjects : projectsOf(workspaces);
  const { now, zone } = clock;
  const today = dailyDate(now, zone);
  const [, month, day] = today.split('-');
  const weekday = new Intl.DateTimeFormat('zh-CN', { timeZone: zone, weekday: 'short' }).format(now);
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);

  useEffect(() => {
    if (!active) return;
    const tick = () => setClock(clockNow());
    tick();
    const interval = window.setInterval(tick, 1000);
    window.addEventListener('focus', tick);
    document.addEventListener('visibilitychange', tick);
    void ensureLoaded().catch(() => {});
    if (!remote) return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', tick);
      document.removeEventListener('visibilitychange', tick);
    };
    const controller = new AbortController();
    void dailyProjects(controller.signal).then(items => {
      if (!controller.signal.aborted) setRemoteProjects(items);
    }, () => {});
    return () => {
      controller.abort();
      window.clearInterval(interval);
      window.removeEventListener('focus', tick);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [active, ensureLoaded, remote]);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const load = (view: DailyView) => readView(view, zone, controller.signal, doneLimit);
    Promise.all([load('today'), load('later'), load('done-today'), view === 'done' ? load('done') : Promise.resolve(null)])
      .then(([today, later, finishedToday, done]) => {
        if (!controller.signal.aborted) {
          setPages(previous => ({ today, later, done: done ?? previous.done, 'done-today': finishedToday }));
          setLoaded(true);
          setLoadError('');
        }
      }, (error: Error) => { if (!controller.signal.aborted) setLoadError(error.message); });
    return () => controller.abort();
  }, [active, view, zone, today, refresh, doneLimit]);

  const mutate: DailyMutate = async command => {
    setError('');
    try { await dailyCommand(command); return true; }
    catch (error) {
      if (command.kind === 'complete' && error instanceof DailyConfirmationRequired) {
        const retry = { ...command, commandId: newCommandId(), confirmRunning: true };
        return await confirm({ title: '确认完成这件事？', description: error.message, confirmLabel: '确认完成',
          action: () => dailyCommand(retry) });
      }
      setError(error instanceof Error ? error.message : String(error));
      return false;
    }
    finally { setRefresh(value => value + 1); }
  };

  const pendingSessions = useRef(new Map<string, DailyOpenSession>());
  async function openSession(item: DailyItem) {
    if (openingSession || !onOpenSession) return;
    const page = view === 'today' && item.completedAt ? pages['done-today'] : pages[view];
    const existing = page?.links?.[item.id]?.find(link => link.type === 'session');
    if (existing?.openable) {
      pendingSessions.current.delete(item.id);
      onOpenLinkedSession?.(existing.sessionId, !!existing.archived);
      return;
    }
    const pending = pendingSessions.current.get(item.id);
    if (existing && !pending) { setError('关联会话尚未就绪。'); return; }
    const input = pending ?? { id: item.id, revision: item.revision, commandId: newCommandId() };
    pendingSessions.current.set(item.id, input);
    const version = navigationVersion.current;
    setOpeningSession(true);
    setError('');
    try {
      const { session, images } = await openDailySession(input);
      pendingSessions.current.delete(item.id);
      // 先放进会话的图片草稿；即使已切走页面，之后打开会话也能看到。
      if (images.length) seedImageDraft(session.sessionId, images);
      if (navigationVersion.current === version) await onOpenSession(session);
    } catch (error) {
      if (error instanceof DailyConflict) pendingSessions.current.delete(item.id);
      if (navigationVersion.current === version) setError(error instanceof Error ? error.message : String(error));
    } finally {
      setOpeningSession(false);
      setRefresh(value => value + 1);
    }
  }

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
    if (item.id !== beforeId) void mutate({ kind: 'sort', id: item.id, revision: item.revision, commandId: newCommandId(), ...(date !== undefined ? { date } : {}), beforeId });
  }

  const links = pages[view]?.links;
  const row = (item: DailyItem, options: { draggable?: boolean; soon?: boolean; overdue?: boolean } = {}) => <DailyRow
    key={item.id} item={item} today={today} projects={projects} mutate={mutate} onChange={() => setRefresh(value => value + 1)}
    links={(view === 'today' && item.completedAt ? pages['done-today'].links : links)?.[item.id] ?? []}
    {...(!remote && links && onOpenTask ? { onOpenTask, onConvert: setSelected } : {})}
    {...(!remote && links && onOpenSession ? { onOpenSession: openSession } : {})}
    openingSession={openingSession} {...options}
    {...(options.draggable ? { onDrag: startDrag, onDrop: (event: DragEvent, target: DailyItem) => drop(event, view === 'today' ? undefined : target.date, target.id) } : {})} />;
  const doing = pages.today.items.filter(item => item.phase.state === 'doing');
  const sorted = pages.today.items.filter(item => item.phase.state === 'todo').sort(sortDaily);
  const timed = sorted.filter(item => item.time !== null);
  const anytime = sorted.filter(item => item.time === null);
  const coming = timed.findIndex(item => item.time! >= time);
  const finished = pages['done-today'];
  const done = pages.done;
  const later = groupDaily(pages.later.items, item => item.date);

  const tabCount = (id: DailyTabId): number | null => {
    if (id === 'today') return pages.today.total;
    if (id === 'later') return pages.later.total;
    return null;
  };
  return <div className={`daily-layout${narrow ? ' mobile' : ''}`}>
    <section className="daily-main">
      <header className="daily-heading">
        {narrow ? (
          <div className="daily-mobile-title-row">
            <h1>日常</h1>
            <time dateTime={today}>{Number(month)}月{Number(day)}日 · {weekday}</time>
          </div>
        ) : (
          <h2><time dateTime={today}>{Number(month)} 月 {Number(day)} 日 <span>· {weekday}</span></time></h2>
        )}
        <nav aria-label="日常视图">
          {tabs.map(([id, label]) => {
            const count = tabCount(id);
            return (
              <button type="button" key={id} aria-pressed={view === id} onClick={() => setView(id)}>
                {label}
                {count !== null && <b>{count}</b>}
              </button>
            );
          })}
        </nav>
      </header>
      <div className="daily-list">
        {loadError && <div className="daily-feedback" role="alert"><span>{loadError}</span>
          <button type="button" className="secondary-button compact" onClick={() => {
            setLoadError(''); setRefresh(value => value + 1);
          }}>重试</button>
        </div>}
        {error && <p className="daily-feedback" role="alert">{error}</p>}
        {!loadError && (!loaded || view === 'done' && !done) && <PageSkeleton variant="list" label="正在读取事项…" />}
        <div hidden={view === 'done'}>
          <DailyEntry today={today} date={view === 'today' ? today : null} zone={zone} active={active} projects={projects} mutate={mutate} />
        </div>
        {loaded && view === 'today' && <>
          {!pages.today.total && <p className="daily-empty">{finished.total ? '今天的事项已完成' : '今天还没有事项'}</p>}
          {!!doing.length && <section className="daily-section">
            <h3 className="daily-group">进行中 <small>{doing.length}</small></h3>
            {doing.map(item => row(item))}
          </section>}
          {!!timed.length && <section className="daily-section">
            <h3 className="daily-group">有时间 <small>{timed.length}</small></h3>
            {timed.map((item, index) => <div key={item.id}>{row(item, {
              overdue: item.time! < time,
              soon: index === coming && minutes(item.time!) - minutes(time) <= 60,
            })}</div>)}
          </section>}
          {!!anytime.length && <section className="daily-section">
            <h3 className="daily-group">随时 <small>{anytime.length}</small></h3>
            {anytime.map(item => row(item, { draggable: true }))}
          </section>}
          {!!finished.total && <details className="daily-done-today"><summary>已完成 <small>{finished.total}</small><ChevronRight className="daily-done-chevron" size={13} strokeWidth={1.8} aria-hidden="true" /></summary>
            {finished.items.map(item => row(item))}
          </details>}
        </>}
        {loaded && view === 'later' && (!later.size ? <p className="daily-empty">之后还没有事项</p>
          : [...later.keys()].sort((a, b) => (a ?? '9999').localeCompare(b ?? '9999')).map(date => {
            const items = later.get(date)!.sort(sortDaily);
            const label = date ? dayLabel(date, today) : '有空再说';
            return <section className="daily-section daily-drop-group" key={date ?? 'unscheduled'} aria-label={label}
              onDragOver={event => event.preventDefault()} onDrop={event => drop(event, date)}>
              <h3 className="daily-group">{label} <small>{items.length}</small></h3>
              {items.map(item => row(item, { draggable: true }))}
            </section>;
          }))}
        {view === 'done' && done && <>
          {!done.total && <p className="daily-empty">还没有已完成的事项</p>}
          {[...groupDaily(done.items, item => dailyDate(new Date(item.completedAt!), zone))].map(([date, items]) => <section className="daily-section" key={date}>
            <h3 className="daily-group">{dayLabel(date, today, false)} <small>{items.length}</small></h3>
            {items.map(item => row(item))}
          </section>)}
          {done.nextOffset !== null && <button type="button" className="secondary-button compact daily-more" onClick={() => setDoneLimit(value => value + 1)}>查看更早事项</button>}
        </>}
      </div>
    </section>
    {active && selected && onOpenTask && <ConvertPanel key={selected.id} item={selected} projects={projects}
      onClose={() => setSelected(null)} onOpenTask={onOpenTask}
      onConverted={() => { setSelected(null); setRefresh(value => value + 1); }} />}
  </div>;
}
