import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, CalendarCheck, CalendarClock, CalendarDays, Check, ChevronRight, Ellipsis, ListChecks, Pencil, Play, RotateCcw } from 'lucide-react';
import { dailyDate, type DailyItem } from '@multivac/contracts';
import { readDailyTaskLinks, readTasksByIds } from '../../data/device-business.js';
import { useMobileWritable } from '../../data/mobile-runtime.js';
import { dailyCommand } from '../../features/daily/daily-api.js';
import { DailyEntry } from '../../features/daily/daily-entry.js';
import { DailyMemo } from '../../features/daily/daily-memo.js';
import { dayLabel, groupDaily, sortDaily, type DailyProject } from '../../features/daily/daily-view.js';
import { useDailyBoard } from '../../features/daily/use-daily-board.js';
import { useTaskRequests } from '../../features/tasks/task-requests-provider.js';
import '../../features/daily/daily.css';
import { changeDaily, convertDaily, convertProblem, NOTE_LIMIT, TITLE_LIMIT, type DailyAction } from './daily-model.js';
import type { LinkedPageProps } from './ports.js';
import { pendingByTask, taskStatus } from './tasks-model.js';
import { Empty, LoadError, RootHead, Sheet, Skeleton, usePolling, useProjects } from './tasks-ui.js';
import { useDeviceTasks } from './tasks.js';

const VIEWS = [['today', '今天'], ['later', '之后'], ['done', '已完成']] as const;
type View = typeof VIEWS[number][0];
const NOTICE_MS = 2800;
const messageOf = (error: unknown) => error instanceof Error ? error.message : '操作失败，请重试。';

function clockNow() {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return { zone, today: dailyDate(new Date(), zone) };
}

/** 当前日期与时区；跨过零点或切回前台时更新。 */
function useClock(active: boolean) {
  const [clock, setClock] = useState(clockNow);
  useEffect(() => {
    if (!active) return;
    const tick = () => setClock(previous => {
      const next = clockNow();
      return next.today === previous.today && next.zone === previous.zone ? previous : next;
    });
    tick();
    const timer = window.setInterval(tick, 30_000);
    document.addEventListener('visibilitychange', tick);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', tick); };
  }, [active]);
  return clock;
}

/**
 * 事项关联的任务。null 表示已核对且没有关联；没有对应的键表示尚未核对，
 * 此时不提供转任务，避免为同一件事重复创建。
 */
function useTaskLinks(items: readonly DailyItem[], active: boolean) {
  const { store } = useDeviceTasks();
  const online = useMobileWritable();
  const [links, setLinks] = useState<Readonly<Record<string, string | null>>>({});
  const ids = useMemo(() => [...new Set(items.map(item => item.id))].sort(), [items]);
  const key = ids.join(',');
  const reading = useRef('');

  async function read() {
    if (!ids.length || reading.current === key) return;
    reading.current = key;
    try {
      const signal = AbortSignal.timeout(15_000);
      const found = await readDailyTaskLinks(ids, signal);
      setLinks(previous => ({ ...previous, ...Object.fromEntries(ids.map(id => [id, found[id] ?? null])) }));
      const taskIds = Object.values(found);
      if (taskIds.length) {
        const { tasks, relations } = await readTasksByIds(taskIds, signal);
        store.merge(tasks, relations);
      }
    } catch { /* 关联只补充说明；保留上次结果，下一轮继续核对。 */ }
    finally { if (reading.current === key) reading.current = ''; }
  }
  usePolling(active, () => void read());
  const latest = useRef(read);
  latest.current = read;
  useEffect(() => { if (active && online) void latest.current(); }, [key, active, online]);

  const link = (itemId: string, taskId: string) => setLinks(previous => ({ ...previous, [itemId]: taskId }));
  return { links, link };
}

export function DeviceDaily({ active, nav, selected }: LinkedPageProps) {
  const { zone, today } = useClock(active);
  const projects = useProjects(active);
  const { tasks, relations } = useDeviceTasks();
  const requests = useTaskRequests();
  const pending = useMemo(() => pendingByTask(requests.items), [requests.items]);
  const [view, setView] = useState<View>('today');
  // 从任务跳来的事项可能早已完成，不在当前清单时再读完成历史。
  const [searchDone, setSearchDone] = useState(false);
  const { board, loaded, error: loadError, refresh, revalidate, showEarlier } = useDailyBoard({
    active, desktop: false, zone, today, withDone: view === 'done' || searchDone, recentOnly: false,
  });
  usePolling(active, revalidate);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirming, setConfirming] = useState<DailyItem | null>(null);
  const [panel, setPanel] = useState<'menu' | 'convert' | 'edit'>('menu');
  const [saving, setSaving] = useState(false);
  useEffect(() => { setPanel('menu'); setSaving(false); setSearchDone(false); }, [selected]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(''), NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const all = useMemo(() => [board.today, board.later, board.parked, board.doneToday, board.done].flatMap(page => page?.items ?? []), [board]);
  const { links, link } = useTaskLinks(all, active);
  const found = selected ? all.find(item => item.id === selected) : undefined;
  // 操作期间事项可能换到别的清单，弹层继续显示最后读到的内容。
  const last = useRef<DailyItem | undefined>(undefined);
  if (found) last.current = found;
  const item = found ?? (last.current?.id === selected ? last.current : undefined);
  useEffect(() => { if (selected && loaded && !item) setSearchDone(true); }, [selected, loaded, item]);

  /** 返回是否已生效；需要确认或失败时停在原处。 */
  async function change(target: DailyItem, action: DailyAction, message: string): Promise<boolean> {
    if (busy) return false;
    setBusy(true);
    setError('');
    try {
      if (await changeDaily(target, action) === 'confirm') { setConfirming(target); return false; }
      setConfirming(null);
      setNotice(message);
      return true;
    } catch (failure) {
      setConfirming(null);
      setError(messageOf(failure));
      return false;
    } finally { setBusy(false); refresh(); }
  }
  const complete = (target: DailyItem, confirmRunning = false) => change(target,
    { kind: 'complete', completed: !target.completedAt, ...(confirmRunning ? { confirmRunning: true } : {}) },
    target.completedAt ? '已恢复为未完成' : '已完成，可在「已完成」中恢复');
  const close = () => nav.back();
  const thenClose = (changed: Promise<boolean>) => void changed.then(done => { if (done) close(); });

  const projectName = (entry: DailyItem) => projects.find(({ projectId }) => projectId === entry.projectId)?.name;
  const statusOf = (itemId: string) => {
    const task = tasks[links[itemId] ?? ''];
    return task && taskStatus(task, pending.get(task.taskId), relations[task.taskId]);
  };
  const row = (entry: DailyItem) => {
    const status = statusOf(entry.id);
    const taskId = links[entry.id];
    const open = () => { setError(''); nav.open({ kind: 'daily', id: entry.id }); };
    const deadline = entry.deadline && `${dayLabel(entry.deadline.date, today, false)} 截止`;
    const details = [entry.time, entry.important && '重点', deadline, projectName(entry)].filter(Boolean).join(' · ');
    return <div className={`dt-daily-row${entry.completedAt ? ' finished' : ''}`} key={entry.id}>
      <button type="button" className="dt-check" role="checkbox" aria-checked={!!entry.completedAt} disabled={!nav.writable || busy}
        aria-label={entry.completedAt ? `恢复 ${entry.title}` : `完成 ${entry.title}`} onClick={() => void complete(entry)}>
        <i>{entry.completedAt && <Check aria-hidden="true" />}</i>
      </button>
      <div className="dt-daily-main">
        <button type="button" className="dt-daily-open" onClick={open}>
          <span className="dt-row-text"><strong>{entry.title}</strong>{details && <small>{details}</small>}</span>
        </button>
        {taskId && status && <button type="button" className="dt-daily-task" onClick={() => nav.open({ kind: 'task', id: taskId })}>
          <ListChecks aria-hidden="true" />任务 · <span className={`dt-tone ${status.tone}`}>{status.label}</span>
        </button>}
      </div>
      <button type="button" className="dt-icon" aria-label={`更多操作：${entry.title}`} aria-haspopup="dialog" onClick={open}><Ellipsis aria-hidden="true" /></button>
    </div>;
  };
  const section = (label: string, items: readonly DailyItem[]) => !!items.length && <section className="dt-group" key={label} aria-label={label}>
    <h2>{label}<i>{items.length}</i></h2><div className="dt-card">{items.map(row)}</div>
  </section>;

  const doing = board.today.items.filter(entry => entry.phase.state === 'doing');
  const todo = board.today.items.filter(entry => entry.phase.state === 'todo').sort(sortDaily);
  const later = [...groupDaily(board.later.items, entry => entry.date)].sort(([a], [b]) => (a ?? '9999').localeCompare(b ?? '9999'));
  const done = [...groupDaily(board.done?.items ?? [], entry => dailyDate(new Date(entry.completedAt ?? entry.createdAt), zone))]
    .sort(([a], [b]) => b.localeCompare(a));
  const weekday = new Intl.DateTimeFormat('zh-CN', { timeZone: 'UTC', weekday: 'short' }).format(new Date(`${today}T00:00:00Z`));
  const [, month, day] = today.split('-');

  return <div className="dt-root">
    <div className="dt-page">
      <RootHead title="日常" note={`${Number(month)}月${Number(day)}日 ${weekday}`} nav={nav} />
      <div className="dt-segments" role="group" aria-label="日常视图">{VIEWS.map(([id, label]) =>
        <button type="button" key={id} aria-pressed={view === id} onClick={() => setView(id)}>{label}</button>)}</div>

      <div className="dt-scroll">
        {loadError && <LoadError message={loadError} onRetry={refresh} />}
        {error && <div className="dt-note danger" role="alert"><span>{error}</span></div>}
        <div className="daily-layout mobile dt-daily-embed" hidden={view === 'done'}>
          <DailyEntry today={today} date={view === 'today' ? today : null} zone={zone} active={active} projects={projects} placeholder="记一件事"
            mutate={async command => {
              setError('');
              try { await dailyCommand(command); return true; }
              catch (failure) { setError(messageOf(failure)); return false; }
              finally { refresh(); }
            }} />
        </div>
        {!loadError && (!loaded || view === 'done' && !board.done) && <Skeleton label="正在读取事项…" />}

        {loaded && view === 'today' && <>
          {!board.today.total && !board.parked.total && <Empty icon={<CalendarCheck aria-hidden="true" />}
            title={board.doneToday.total ? '今天的事都做完了' : '今天还没有事项'}>在上面写下要做的事，也可以从「之后」移过来。</Empty>}
          {section('进行中', doing)}
          {section('待办', todo)}
          {section('稍后继续', board.parked.items)}
          {section('今天已完成', board.doneToday.items)}
        </>}
        {loaded && view === 'later' && (later.length
          ? later.map(([date, items]) => section(date ? dayLabel(date, today) : '有空再说', items.sort(sortDaily)))
          : <Empty icon={<CalendarDays aria-hidden="true" />} title="之后还没有事项">写下还没定日期的事，或把今天的事移到之后。</Empty>)}
        {view === 'done' && board.done && <>
          {done.length ? done.map(([date, items]) => section(dayLabel(date, today), items))
            : <Empty icon={<CalendarCheck aria-hidden="true" />} title="还没有已完成的事项">完成的事会按日期列在这里。</Empty>}
          {board.done.hasMore && <button type="button" className="dt-link" onClick={showEarlier}>查看更早事项</button>}
        </>}
      </div>
      {notice && <div className="dt-toast" role="status">{notice}</div>}
    </div>

    {active && selected && !item && <Sheet title="日常事项" onClose={close}>
      {loaded && board.done ? <p className="dt-muted">没有找到这件事，它可能已被删除，或完成时间较早。</p>
        : loadError ? <LoadError message={loadError} onRetry={refresh} /> : <Skeleton label="正在读取事项…" />}
    </Sheet>}
    {active && item && !confirming && panel === 'menu' && <ItemSheet key={item.id} item={item} today={today} taskId={links[item.id]}
      status={statusOf(item.id)?.label} project={projectName(item)} error={error} writable={nav.writable} busy={busy} onClose={close}
      onOpenTask={id => nav.open({ kind: 'task', id })} onConvert={() => setPanel('convert')} onEdit={() => setPanel('edit')}
      onComplete={() => thenClose(complete(item))}
      onResume={() => thenClose(change(item, { kind: 'resume' }, '已继续处理'))}
      onMove={date => thenClose(change(item, { kind: 'sort', date, beforeId: null }, date ? '已移到今天' : '已移到之后'))} />}
    {active && item && panel === 'convert' && <ConvertSheet key={item.id} item={item} projects={projects} writable={nav.writable} onClose={close}
      // 事项页仍留在任务下层，先收起表单，返回时不再出现已提交的转换。
      onOpenTask={id => { setPanel('menu'); nav.open({ kind: 'task', id }); }}
      onCreated={taskId => { link(item.id, taskId); refresh(); }}
      onFinished={started => { setNotice(started ? '任务已创建并启动' : '任务已创建'); close(); }} />}
    {active && item && panel === 'edit' && <div className="daily-layout mobile dt-daily-embed">
      <DailyMemo key={item.id} item={item} today={today} projects={projects} projectNames={projects} saving={saving} onSaving={setSaving}
        onClose={close} onChange={refresh} />
    </div>}
    {active && confirming && <Sheet title="关联的工作还在执行" busy={busy} onClose={() => setConfirming(null)} footer={<>
      <button type="button" className="dt-button" disabled={busy} onClick={() => setConfirming(null)}>取消</button>
      <button type="button" className="dt-button primary" disabled={busy || !nav.writable} onClick={() => {
        const target = confirming;
        void complete(target, true).then(changed => { if (changed && selected === target.id) close(); });
      }}>仍标为完成</button>
    </>}><p>标为完成后，正在执行的工作不会停止。</p></Sheet>}
  </div>;
}

function ItemSheet({ item, today, taskId, status, project, error, writable, busy, onClose, onOpenTask, onConvert, onEdit, onComplete, onResume, onMove }: {
  item: DailyItem; today: string;
  /** undefined 表示关联尚未核对。 */
  taskId: string | null | undefined;
  status: string | undefined; project: string | undefined; error: string; writable: boolean; busy: boolean;
  onClose: () => void; onOpenTask: (id: string) => void; onConvert: () => void; onEdit: () => void;
  onComplete: () => void; onResume: () => void; onMove: (date: string | null) => void;
}) {
  const disabled = !writable || busy;
  const open = !item.completedAt;
  const parked = item.phase.state === 'parked';
  const inToday = item.date !== null && item.date <= today;
  const details = [item.date ? dayLabel(item.date, today) : '未定日期', item.time, project].filter(Boolean).join(' · ');
  return <Sheet title={item.title} busy={busy} onClose={onClose}>
    <p className="dt-muted">{details}</p>
    {error && <p className="dt-error" role="alert">{error}</p>}
    <div className="dt-actions">
      {taskId && <button type="button" onClick={() => onOpenTask(taskId)}><ListChecks aria-hidden="true" />
        <span>查看任务{status && <small>{status}</small>}</span><ChevronRight aria-hidden="true" /></button>}
      {!taskId && open && <button type="button" disabled={disabled || taskId === undefined} onClick={onConvert}><ListChecks aria-hidden="true" />
        <span>转为任务<small>{taskId === undefined ? '正在核对是否已有任务…' : '交给 Agent 执行'}</small></span><ChevronRight aria-hidden="true" /></button>}
      {parked && open && <button type="button" disabled={disabled} onClick={onResume}><Play aria-hidden="true" /><span>继续处理</span></button>}
      <button type="button" disabled={disabled} onClick={onComplete}>{open ? <Check aria-hidden="true" /> : <RotateCcw aria-hidden="true" />}
        <span>{open ? '标记完成' : '恢复为未完成'}</span></button>
      {open && !parked && (inToday
        ? <button type="button" disabled={disabled} onClick={() => onMove(null)}><CalendarClock aria-hidden="true" /><span>移到之后</span></button>
        : <button type="button" disabled={disabled} onClick={() => onMove(today)}><ArrowRight aria-hidden="true" /><span>移到今天</span></button>)}
      <button type="button" onClick={onEdit}><Pencil aria-hidden="true" /><span>编辑事项</span></button>
    </div>
  </Sheet>;
}

type ConvertState = { kind: 'editing'; error: string } | { kind: 'submitting' } | { kind: 'unconfirmed'; taskId: string };

function ConvertSheet({ item, projects, writable, onClose, onOpenTask, onCreated, onFinished }: {
  item: DailyItem; projects: readonly DailyProject[]; writable: boolean; onClose: () => void; onOpenTask: (id: string) => void;
  onCreated: (taskId: string) => void; onFinished: (started: boolean) => void;
}) {
  // 固定打开表单时的版本：期间事项被修改应报冲突，不能带着旧标题提交。
  const [base] = useState(item);
  const [title, setTitle] = useState(item.title);
  const [note, setNote] = useState('');
  const [projectId, setProjectId] = useState(item.projectId);
  const [state, setState] = useState<ConvertState>({ kind: 'editing', error: '' });
  const submitting = state.kind === 'submitting';

  async function submit(start: boolean) {
    const form = { projectId, title, note };
    const problem = convertProblem(form);
    if (problem) { setState({ kind: 'editing', error: problem }); return; }
    setState({ kind: 'submitting' });
    try {
      const result = await convertDaily(base, form, start);
      onCreated(result.taskId);
      if (result.start === 'unconfirmed') setState({ kind: 'unconfirmed', taskId: result.taskId });
      else onFinished(result.start === 'started');
    } catch (failure) { setState({ kind: 'editing', error: messageOf(failure) }); }
  }

  if (state.kind === 'unconfirmed') return <Sheet key="unconfirmed" title="任务已创建，启动结果未确认" onClose={onClose} footer={<>
    <button type="button" className="dt-button" onClick={onClose}>稍后</button>
    <button type="button" className="dt-button primary" onClick={() => onOpenTask(state.taskId)}>查看任务</button>
  </>}><p>没有收到启动结果。任务已保存，不会重复创建；可以打开任务查看状态，再决定是否启动。</p></Sheet>;

  return <Sheet key="form" title="转为任务" busy={submitting} onClose={onClose} footer={<>
    <button type="button" className="dt-button" disabled={!writable || submitting} onClick={() => void submit(false)}>创建任务</button>
    <button type="button" className="dt-button primary" disabled={!writable || submitting} onClick={() => void submit(true)}>{submitting ? '正在创建…' : '创建并启动'}</button>
  </>}>
    <div className="dt-form">
      <label>项目<select value={projectId ?? ''} disabled={submitting || base.projectId !== null} onChange={event => setProjectId(event.target.value || null)}>
        <option value="">不归入项目</option>
        {base.projectId && !projects.some(project => project.projectId === base.projectId) && <option value={base.projectId}>事项所属项目</option>}
        {projects.map(project => <option key={project.projectId} value={project.projectId}>{project.name}</option>)}
      </select></label>
      <label>标题<textarea className="dt-title-input" rows={2} value={title} maxLength={TITLE_LIMIT} disabled={submitting}
        onChange={event => setTitle(event.target.value.replace(/\s*\n\s*/gu, ' '))} /></label>
      <label>说明（可选）<textarea rows={4} value={note} maxLength={NOTE_LIMIT} disabled={submitting} placeholder="补充背景、范围和期望的成果" onChange={event => setNote(event.target.value)} /></label>
      {state.kind === 'editing' && state.error && <p className="dt-error" role="alert">{state.error}</p>}
      {!writable && <p className="dt-muted">未连接，连接后可以创建。</p>}
    </div>
  </Sheet>;
}
