import { useEffect, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { dailyDate, type DailyCommand, type DailyDraft, type DailyItem, type DailyLinkCommand, type DailyOpenSession, type DailyWork, type WorkspaceSession } from '@multivac/contracts';
import { newCommandId } from '../../data/command-id.js';
import { useMediaQuery, useNarrowViewport } from '../../app/narrow-viewport.js';
import { PageSkeleton } from '../../components/page-skeleton.js';
import { useRemoteConversation } from '../assistant/remote-context.js';
import { sessionReadSnapshot } from '../assistant/session-read.js';
import { projectsOf } from '../projects/project-directories.js';
import { useNamedWorkspaces, useOptionalWorkspaces } from '../workspace/workspace-sessions-provider.js';
import { convertDailyItem, DailyConflict, DailyConfirmationRequired, dailyCommand, dailyLinkCommand, dailyProjects, openDailySession, type ConvertInput } from './daily-api.js';
import { seedImageDraft } from '../assistant/image-draft.js';
import { ConvertPanel } from './daily-convert.js';
import { DoneColumn, DoneDays, DoneResult } from './daily-done.js';
import { DailyEntry } from './daily-entry.js';
import { DailyOngoing, FinishPanel, type OngoingActions } from './daily-ongoing.js';
import { DailyRow, type DailyMutate } from './daily-row.js';
import { dayLabel, groupDaily, sortDaily, workRef, type DailyProject } from './daily-view.js';
import { useDailyBoard } from './use-daily-board.js';
import './daily.css';

const tabs = [
  ['today', '今天'],
  ['later', '之后'],
  ['done', '已完成'],
] as const;

/** 够宽才放得下「已完成」右栏；与手机判断分开，中间宽度保留「已完成」标签。 */
const WIDE_QUERY = '(min-width: 1100px)';
const NOTICE_MS = 2800;

type DailyTabId = (typeof tabs)[number][0];
type RowOptions = { draggable?: boolean; soon?: boolean; overdue?: boolean; menu?: boolean; hideTime?: boolean; onPark?: () => void; parkExpanded?: boolean };
/** 转任务对话框的来源：已有事项，或等待补选项目的录入草稿；后者用 resolve 告诉输入框是否已创建。 */
type Converting = { item: DailyItem } | { item: DailyDraft; resolve: (created: boolean) => void };

const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
const zoneNow = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const clockNow = () => ({ now: new Date(), zone: zoneNow() });
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

export function DailyApp({ active, onOpenTask, onOpenSession, onOpenLinkedSession, onOpenTerminal }: {
  active: boolean;
  /** 以下导航仅本机桌面提供；远程与手机入口不注入。 */
  onOpenTask?: (id: string) => void;
  onOpenSession?: (session: WorkspaceSession) => Promise<boolean>;
  onOpenLinkedSession?: (id: string, archived: boolean) => void;
  onOpenTerminal?: (id: string) => void;
}) {
  const narrow = useNarrowViewport();
  const remote = useRemoteConversation();
  const wide = useMediaQuery(WIDE_QUERY) && !narrow;
  const desktop = !remote && !narrow;
  const [view, setView] = useState<DailyTabId>('today');
  const [clock, setClock] = useState(clockNow);
  const [converting, setConverting] = useState<Converting | null>(null);
  const [confirming, setConfirming] = useState<Extract<DailyCommand, { kind: 'complete' }> | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<{ text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const navigationVersion = useRef(0);
  useLayoutEffect(() => () => { navigationVersion.current++; }, [active]);
  const drag = useRef<DailyItem | null>(null);
  const { workspaces, ensureLoaded } = useOptionalWorkspaces();
  const [remoteProjects, setRemoteProjects] = useState<readonly DailyProject[]>([]);
  const projects = remote ? remoteProjects : projectsOf(workspaces);
  // 只用于显示名称：已删除项目的事项仍写原项目名，选择与分组只用现有项目。
  const namedProjects = projectsOf(useNamedWorkspaces());
  const projectNames = remote ? remoteProjects : namedProjects;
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

  const { board, loaded, error: loadError, refresh, showEarlier } = useDailyBoard({
    active, desktop, zone, today, withDone: wide || view === 'done', recentOnly: wide,
  });

  // 拉宽后完成记录移到右栏，「已完成」标签随之消失，正停在该标签时回到今天。
  useEffect(() => { if (wide && view === 'done') setView('today'); }, [wide, view]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const mutate: DailyMutate = async command => {
    setError('');
    try {
      await dailyCommand(command);
      setConfirming(null);
      return true;
    } catch (error) {
      if (command.kind === 'complete' && error instanceof DailyConfirmationRequired) setConfirming(command);
      else setError(messageOf(error));
      return false;
    } finally { refresh(); }
  };

  /** 归属类操作：同一时刻只处理一个，成功后给出一句回执。 */
  async function changeLink(command: DailyLinkCommand, message?: string): Promise<boolean> {
    if (busy) return false;
    setBusy(true);
    setError('');
    try {
      await dailyLinkCommand(command);
      if (message) setNotice({ text: message });
      return true;
    } catch (error) {
      setError(messageOf(error));
      return false;
    } finally {
      setBusy(false);
      refresh();
    }
  }

  const openWork = (work: DailyWork) => {
    if (!work.openable) return;
    if (work.type === 'task') onOpenTask?.(work.taskId);
    else if (work.type === 'terminal') onOpenTerminal?.(work.terminalId);
    else onOpenLinkedSession?.(work.sessionId, !!work.archived);
  };
  const candidate = (work: DailyWork) => {
    const readCursor = work.type === 'session'
      ? sessionReadSnapshot().find(read => read.sessionId === work.sessionId)?.cursor : undefined;
    return { commandId: newCommandId(), ref: workRef(work), zone, ...(readCursor ? { readCursor } : {}) };
  };
  const version = (item: DailyItem) => ({ commandId: newCommandId(), id: item.id, revision: item.revision });
  const ongoingActions: OngoingActions = {
    open: openWork,
    park: async (item, reason) => {
      const done = await mutate({ ...version(item), kind: 'park', ...(reason ? { reason } : {}) });
      if (done) setNotice({ text: '已收到「稍后继续」，AI 的工作不会停' });
      return done;
    },
    resume: item => mutate({ ...version(item), kind: 'resume' }),
    unlink: (item, work) => changeLink({ ...version(item), kind: 'unlink', ref: workRef(work) }),
    claim: (work, target) => target
      ? changeLink({ kind: 'claim', ...candidate(work), target: { id: target.id, revision: target.revision } }, `已归入「${target.title}」`)
      : changeLink({ kind: 'claim', ...candidate(work), target: { new: true, title: work.title.slice(0, 200) } }),
    ignore: work => changeLink({ kind: 'ignore', ...candidate(work) }, '已忽略，工作本身不受影响'),
  };

  // 按内容记住未确认的命令：响应丢失后，无论直接重试还是关掉对话框重来，都沿用原命令，避免建出两份。
  const pendingConverts = useRef(new Map<string, string>());
  async function convert(input: ConvertInput) {
    // 只取决定结果的内容并固定顺序：在对话框里补选项目，和在输入框里写明项目，算同一次创建。
    const key = JSON.stringify([input.projectId, input.title, input.kind === 'convert' ? [input.id, input.revision] : input.draft]);
    const commandId = pendingConverts.current.get(key) ?? newCommandId();
    pendingConverts.current.set(key, commandId);
    const receipt = await convertDailyItem({ ...input, commandId });
    pendingConverts.current.delete(key);
    return receipt;
  }
  async function createWithTask(draft: DailyDraft): Promise<boolean> {
    const { projectId, title } = draft;
    if (!projectId) return new Promise(resolve => setConverting({ item: draft, resolve }));
    await convert({ kind: 'createWithTask', draft, projectId, title });
    taskCreated();
    return true;
  }
  function taskCreated() {
    setNotice({ text: '已记下，并创建了任务。点「未启动」可以去启动' });
    refresh();
  }

  const [openingSession, setOpeningSession] = useState(false);
  const pendingSessions = useRef(new Map<string, DailyOpenSession>());
  async function openSession(item: DailyItem) {
    if (openingSession || !onOpenSession) return;
    const sessions = (board.links[item.id] ?? []).filter(link => link.type === 'session')
      .sort((a, b) => (b.activityAt ?? '').localeCompare(a.activityAt ?? ''));
    const existing = sessions.find(link => link.openable);
    if (existing) {
      pendingSessions.current.delete(item.id);
      openWork(existing);
      return;
    }
    const pending = pendingSessions.current.get(item.id);
    if (sessions.length && !pending) { setError('关联会话尚未就绪。'); return; }
    const input = pending ?? version(item);
    pendingSessions.current.set(item.id, input);
    const navigation = navigationVersion.current;
    setOpeningSession(true);
    setError('');
    try {
      const { session, images } = await openDailySession(input);
      pendingSessions.current.delete(item.id);
      // 先放进会话的图片草稿；即使已切走页面，之后打开会话也能看到。
      if (images.length) seedImageDraft(session.sessionId, images);
      if (navigationVersion.current === navigation) await onOpenSession(session);
    } catch (error) {
      if (error instanceof DailyConflict) pendingSessions.current.delete(item.id);
      if (navigationVersion.current === navigation) setError(messageOf(error));
    } finally {
      setOpeningSession(false);
      refresh();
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

  const linksOf = (item: DailyItem) => desktop ? board.links[item.id] ?? [] : [];
  const row = (item: DailyItem, { draggable, ...options }: RowOptions = {}) => {
    const links = linksOf(item);
    const convertible = desktop && !!onOpenTask && !item.completedAt && !links.some(link => link.type === 'task');
    return <DailyRow item={item} today={today} projects={projects} projectNames={projectNames} mutate={mutate} onChange={refresh}
      hasSession={links.some(link => link.type === 'session')} openingSession={openingSession}
      {...(convertible ? { onConvert: (item: DailyItem) => setConverting({ item }) } : {})}
      {...(desktop && onOpenSession ? { onOpenSession: openSession } : {})} {...options}
      {...(draggable ? { onDrag: startDrag, onDrop: (event: DragEvent, target: DailyItem) => drop(event, view === 'today' ? undefined : target.date, target.id) } : {})} />;
  };
  const confirmation = (item: DailyItem) => confirming?.id === item.id && <FinishPanel
    running={linksOf(item).some(link => link.running)} onCancel={() => setConfirming(null)}
    onConfirm={() => void mutate({ ...version(item), kind: 'complete', completed: true, confirmRunning: true })} />;
  const listRow = (item: DailyItem, options?: RowOptions) => <div key={item.id}>{row(item, options)}{confirmation(item)}</div>;
  const doneRow = (item: DailyItem) => <div className="daily-done-item" key={item.id}>
    {row(item, { menu: wide })}
    {desktop && <DoneResult links={linksOf(item)} result={board.result[item.id]} onOpen={openWork} />}
  </div>;

  const doing = board.today.items.filter(item => item.phase.state === 'doing');
  const sorted = board.today.items.filter(item => item.phase.state === 'todo').sort(sortDaily);
  const timed = sorted.filter(item => item.time !== null);
  const anytime = sorted.filter(item => item.time === null);
  const coming = timed.findIndex(item => item.time! >= time);
  const finished = board.doneToday;
  const later = groupDaily(board.later.items, item => item.date);

  /** 没定日期的事按项目分组，避免堆成一长串；项目已移除的归入「其他」。 */
  const byProject = (items: readonly DailyItem[]) => {
    const groups = groupDaily(items, item => projects.some(project => project.projectId === item.projectId) ? item.projectId : null);
    return [...projects, { projectId: null, name: '其他' }].map(({ projectId, name }) => {
      const own = groups.get(projectId);
      return own && <div className="daily-project-group" role="group" aria-label={name} key={projectId ?? 'none'}>
        <h4>{name}</h4>
        {own.map(item => listRow(item, { draggable: true }))}
      </div>;
    });
  };

  const tabCount = (id: DailyTabId): number | null => {
    if (id === 'today') return board.today.total;
    if (id === 'later') return board.later.total;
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
          {tabs.filter(([id]) => !wide || id !== 'done').map(([id, label]) => {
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
          <button type="button" className="secondary-button compact" onClick={refresh}>重试</button>
        </div>}
        {error && <p className="daily-feedback" role="alert">{error}</p>}
        {!loadError && (!loaded || view === 'done' && !board.done) && <PageSkeleton variant="list" label="正在读取事项…" />}
        <div hidden={view === 'done'}>
          <DailyEntry today={today} date={view === 'today' ? today : null} zone={zone} active={active} projects={projects} mutate={mutate}
            {...(desktop && onOpenTask ? { onCreateTask: createWithTask } : {})} />
        </div>
        {loaded && view === 'today' && <>
          <DailyOngoing desktop={desktop} items={doing} parked={board.parked.items} unassigned={board.unassigned} links={board.links}
            busy={busy} actions={ongoingActions} row={(item, extra) => row(item, extra)} confirmation={confirmation} />
          {!board.today.total && <p className="daily-empty">{finished.total ? '今天的事项已完成' : '今天还没有事项'}</p>}
          {!!timed.length && <section className="daily-section">
            <h3 className="daily-group">有时间 <small>{timed.length}</small></h3>
            {timed.map((item, index) => listRow(item, {
              overdue: item.time! < time,
              soon: index === coming && minutes(item.time!) - minutes(time) <= 60,
            }))}
          </section>}
          {!!anytime.length && <section className="daily-section">
            <h3 className="daily-group">随时 <small>{anytime.length}</small></h3>
            {anytime.map(item => listRow(item, { draggable: true }))}
          </section>}
          {!wide && !!finished.total && <details className="daily-done-today"><summary>已完成 <small>{finished.total}</small><ChevronRight className="daily-done-chevron" size={13} strokeWidth={1.8} aria-hidden="true" /></summary>
            {finished.items.map(doneRow)}
          </details>}
        </>}
        {loaded && view === 'later' && (!later.size ? <p className="daily-empty">之后还没有事项</p>
          : [...later.keys()].sort((a, b) => (a ?? '9999').localeCompare(b ?? '9999')).map(date => {
            const items = later.get(date)!.sort(sortDaily);
            const label = date ? dayLabel(date, today) : '有空再说';
            return <section className="daily-section daily-drop-group" key={date ?? 'unscheduled'} aria-label={label}
              onDragOver={event => event.preventDefault()} onDrop={event => drop(event, date)}>
              <h3 className="daily-group">{label} <small>{items.length}</small></h3>
              {date ? items.map(item => listRow(item, { draggable: true })) : byProject(items)}
            </section>;
          }))}
        {view === 'done' && !wide && board.done && <>
          {!board.done.items.length && <p className="daily-empty">还没有已完成的事项</p>}
          <DoneDays items={board.done.items} today={today} zone={zone} row={doneRow} />
          {board.done.hasMore && <button type="button" className="secondary-button compact daily-more" onClick={showEarlier}>查看更早事项</button>}
        </>}
      </div>
    </section>
    {wide && <DoneColumn items={board.done?.items} hasMore={!!board.done?.hasMore} onMore={showEarlier} today={today} zone={zone} row={doneRow} />}
    {active && converting && onOpenTask && <ConvertPanel key={'id' in converting.item ? converting.item.id : 'draft'} item={converting.item} projects={projects} convert={convert}
      onOpenTask={onOpenTask}
      onClose={() => {
        if ('resolve' in converting) converting.resolve(false);
        setConverting(null);
      }}
      onConverted={started => {
        if ('resolve' in converting) converting.resolve(true);
        setConverting(null);
        if ('resolve' in converting && !started) taskCreated();
        else refresh();
      }} />}
    {notice && <div className="daily-toast" role="status">{notice.text}</div>}
  </div>;
}
