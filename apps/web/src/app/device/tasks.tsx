import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { CalendarCheck, Check, ChevronDown, ChevronRight, CircleAlert, FileText, GitBranch, ListChecks, LoaderCircle, MessageSquare, Search, SearchX, X } from 'lucide-react';
import type { ArtifactVersion, DeviceTaskDetail, InboxItem, Task, TaskEvent, TaskRelationSummary } from '@multivac/contracts';
import { AssistantApiError } from '../../data/assistant-api.js';
import { readArtifact, readTaskPage, readTasksByIds } from '../../data/device-business.js';
import { useMobileWritable } from '../../data/mobile-runtime.js';
import { MarkdownBody } from '../../features/assistant/markdown-body.js';
import type { DailyProject } from '../../features/daily/daily-view.js';
import { formatEventTime, presentTaskEvents } from '../../features/tasks/task-event-presentation.js';
import { plainSummary } from '../../features/tasks/task-panel-state.js';
import { useTaskRequests } from '../../features/tasks/task-requests-provider.js';
import type { DeviceNav, TaskPageProps } from './ports.js';
import { DeviceTasksStore, ownedByParent, pendingByTask, TASK_GROUPS, taskAction, taskGroup, taskStatus, type TaskGroupId } from './tasks-model.js';
import { DetailHead, Empty, LinkRow, listTime, LoadError, RootHead, Sheet, Skeleton, usePolling, useProjects } from './tasks-ui.js';

const TasksContext = createContext<DeviceTasksStore | null>(null);

/** 设备端任务状态；挂载时不主动请求，由可见页面按需读取。 */
export function DeviceTasksProvider({ children }: { children: ReactNode }) {
  const [store] = useState(() => new DeviceTasksStore());
  return <TasksContext.Provider value={store}>{children}</TasksContext.Provider>;
}

export function useDeviceTasks() {
  const store = useContext(TasksContext);
  if (!store) throw new Error('缺少 DeviceTasksProvider。');
  return { ...useSyncExternalStore(store.subscribe, store.snapshot), store };
}

/** 是否有任务正在执行，用于底栏标记；父任务处理子项时自身也处于执行中，按服务端计数即可。 */
export function useTaskActivity(enabled: boolean): boolean {
  const [running, setRunning] = useState(false);
  const online = useMobileWritable();
  const reading = useRef(false);
  usePolling(enabled, () => {
    if (reading.current) return;
    reading.current = true;
    void readTaskPage({ statuses: 'running', limit: '1' }, AbortSignal.timeout(15_000))
      .then(page => setRunning(page.total > 0), () => undefined)
      .finally(() => { reading.current = false; });
  });
  return enabled && online && running;
}

export function DeviceTasks({ active, nav, target }: TaskPageProps) {
  const { items } = useTaskRequests();
  const pending = useMemo(() => pendingByTask(items), [items]);
  return <div className="dt-root">
    {/* 每层页面由外壳保留各自的实例，列表与详情不在同一实例内切换。 */}
    {!target && <div className="dt-page"><TaskList active={active} nav={nav} pending={pending} /></div>}
    {target?.kind === 'task' && <TaskDetailPage key={target.id} taskId={target.id} active={active} nav={nav} pending={pending.get(target.id)} />}
    {target?.kind === 'artifact' && <ArtifactPage key={target.id} versionId={target.id} taskId={target.taskId} active={active} nav={nav} pending={pending.get(target.taskId)} />}
  </div>;
}

const SEARCH_DELAY_MS = 250;

function TaskList({ active, nav, pending }: { active: boolean; nav: DeviceNav; pending: ReadonlyMap<string, InboxItem> }) {
  const { store, ...state } = useDeviceTasks();
  const projects = useProjects(active);
  const [query, setQuery] = useState(state.filter.query);
  const [choosing, setChoosing] = useState(false);
  const [doneOpen, setDoneOpen] = useState(false);
  const { projectId } = state.filter;
  usePolling(active, () => void store.refresh());

  useEffect(() => {
    const timer = window.setTimeout(() => store.setFilter({ query, projectId: store.snapshot().filter.projectId }), SEARCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [query, store]);

  const groups = useMemo(() => {
    const result: Record<TaskGroupId, Task[]> = { attention: [], running: [], idle: [], done: [] };
    for (const id of new Set([...state.open, ...state.done])) {
      const task = state.tasks[id];
      if (task) result[taskGroup(task, pending.get(id))].push(task);
    }
    return result;
  }, [state.open, state.done, state.tasks, pending]);
  const empty = TASK_GROUPS.every(({ id }) => !groups[id].length);
  const chooseProject = (id: string | null) => { store.setFilter({ query, projectId: id }); setChoosing(false); };
  const clear = () => { setQuery(''); store.setFilter({ query: '', projectId: null }); };
  const row = (task: Task) => <TaskRow key={task.taskId} task={task} pending={pending.get(task.taskId)} relation={state.relations[task.taskId]}
    projects={projects} onOpen={() => nav.open({ kind: 'task', id: task.taskId })} />;

  return <>
    <RootHead title="任务" nav={nav} />
    <div className="dt-tools">
      <label className="dt-field"><Search aria-hidden="true" />
        <input type="search" aria-label="搜索任务" placeholder="搜索任务" maxLength={200} value={query} onChange={event => setQuery(event.target.value)} />
        {query && <button type="button" className="dt-icon" aria-label="清除搜索" onClick={() => setQuery('')}><X aria-hidden="true" /></button>}
      </label>
      <button type="button" className={`dt-pick${projectId ? ' on' : ''}`} aria-label={`按项目筛选，当前${projectName(projectId, projects) ?? '全部项目'}`} onClick={() => setChoosing(true)}>
        <span>{projectName(projectId, projects) ?? '全部项目'}</span><ChevronDown aria-hidden="true" />
      </button>
    </div>
    <div className="dt-scroll">
      {state.error && <LoadError message={state.error} onRetry={() => void store.refresh()} />}
      {state.list === 'loading' && <Skeleton label="正在读取任务…" />}
      {state.list === 'ready' && empty && (state.filtered
        ? <Empty icon={<SearchX aria-hidden="true" />} title="没有找到" action={<button type="button" className="dt-button" onClick={clear}>清除条件</button>}>换个关键词或项目再试。</Empty>
        : <Empty icon={<ListChecks aria-hidden="true" />} title="还没有任务"
          action={<button type="button" className="dt-button" onClick={() => nav.showTab('daily')}>去日常</button>}>可以把日常事项转成任务，或让 Multivac 帮你创建。</Empty>)}
      {TASK_GROUPS.map(({ id, label }) => {
        const tasks = groups[id];
        if (!tasks.length) return null;
        if (id !== 'done') return <section className="dt-group" key={id} aria-label={label}>
          <h2 data-group={id}>{label}<i>{tasks.length}</i></h2><div className="dt-card">{tasks.map(row)}</div>
        </section>;
        return <section className="dt-group" key={id} aria-label={label}>
          <button type="button" className="dt-group-toggle" aria-expanded={doneOpen} onClick={() => setDoneOpen(!doneOpen)}>
            {label}<i>{state.doneTotal}</i><ChevronRight aria-hidden="true" />
          </button>
          {doneOpen && <><div className="dt-card">{tasks.map(row)}</div>
            {state.done.length < state.doneTotal && <button type="button" className="dt-link" disabled={state.loadingMore} onClick={() => void store.loadMoreDone()}>
              {state.loadingMore ? '正在读取…' : '显示更多'}</button>}</>}
        </section>;
      })}
    </div>
    {choosing && <Sheet title="选择项目" onClose={() => setChoosing(false)}>
      <div role="radiogroup" aria-label="项目">
        {[{ id: null, name: '全部项目' }, { id: 'daily', name: '未归入项目' }, ...projects.map(project => ({ id: project.projectId, name: project.name }))].map(({ id, name }) =>
          <button type="button" className="dt-option" role="radio" key={id ?? 'all'} aria-checked={projectId === id} onClick={() => chooseProject(id)}>
            <span>{name}</span>{projectId === id && <Check aria-hidden="true" />}
          </button>)}
      </div>
    </Sheet>}
  </>;
}

/** 任务查询以 daily 表示未归入项目；没有筛选时返回 undefined。 */
function projectName(id: string | null, projects: readonly DailyProject[]): string | undefined {
  if (id === 'daily') return '未归入项目';
  return id === null ? undefined : projects.find(project => project.projectId === id)?.name ?? '已选项目';
}
const taskProject = (task: Task, projects: readonly DailyProject[]) =>
  task.projectId ? projects.find(project => project.projectId === task.projectId)?.name ?? '' : '未归入项目';

/** 当前最需要知道的一句话：等待什么、为什么停下或接下来做什么。 */
function taskSummary(task: Task, pending?: InboxItem, relation?: TaskRelationSummary): string {
  if (pending) return plainSummary(pending.title);
  if (ownedByParent(task)) return '由父任务统一处理';
  if (task.humanOnly && task.status === 'idle') return '由你自己完成';
  const unmet = relation?.dependencies.firstUnmet;
  if (unmet && ['idle', 'queued'].includes(task.status)) return `等待「${unmet.title}」`;
  if (task.status === 'running') return plainSummary(task.nextStep);
  if (task.status === 'idle') return task.goal.trim() === task.title.trim() ? '' : plainSummary(task.goal);
  return task.status === 'done' ? '' : plainSummary(task.reason);
}

function TaskRow({ task, pending, relation, projects, onOpen }: {
  task: Task; pending: InboxItem | undefined; relation: TaskRelationSummary | undefined; projects: readonly DailyProject[]; onOpen: () => void;
}) {
  const status = taskStatus(task, pending, relation);
  const summary = taskSummary(task, pending, relation);
  const project = taskProject(task, projects);
  return <button type="button" className="dt-row" onClick={onOpen}>
    <span className="dt-row-text"><strong>{task.title}</strong>
      <small>{project && `${project} · `}<span className={`dt-tone ${status.tone}`}>{[status.label, summary].filter(Boolean).join('，')}</span></small>
    </span>
    {taskGroup(task, pending) === 'running' ? <LoaderCircle className="dt-running spin" aria-hidden="true" /> : <ChevronRight className="dt-chevron" aria-hidden="true" />}
  </button>;
}

const QUEUED_REREAD_MS = 600;

/** 新读到的首页与已翻出的旧进展合并；离开太久而首页接不上时，从首页重新开始翻。 */
function mergeEvents(previous: { events: TaskEvent[]; before: number | null } | null, detail: DeviceTaskDetail) {
  const { events, nextEventBefore } = detail;
  const first = { events, before: nextEventBefore };
  if (!previous?.events.length || !events.length) return first;
  const oldest = events[events.length - 1]!.eventId;
  if (previous.events[0]!.eventId < oldest && nextEventBefore !== null) return first;
  const earlier = previous.events.filter(event => event.eventId < oldest);
  return earlier.length ? { events: [...events, ...earlier], before: previous.before } : first;
}

function TaskDetailPage({ taskId, active, nav, pending }: { taskId: string; active: boolean; nav: DeviceNav; pending: InboxItem | undefined }) {
  const { store, tasks, relations, controls } = useDeviceTasks();
  const projects = useProjects(active);
  const [detail, setDetail] = useState<DeviceTaskDetail | null>(null);
  const [progress, setProgress] = useState<{ events: TaskEvent[]; before: number | null } | null>(null);
  const [error, setError] = useState('');
  const [missing, setMissing] = useState(false);
  const [paging, setPaging] = useState(false);
  const [pageError, setPageError] = useState('');
  const reading = useRef(false);

  async function load() {
    if (reading.current) return;
    reading.current = true;
    try {
      const next = await store.readDetail(taskId, undefined, AbortSignal.timeout(15_000));
      setDetail(next);
      setProgress(previous => mergeEvents(previous, next));
      setError('');
      setMissing(false);
      // 依赖、父任务与子任务只补充说明，读取失败不影响任务本身。
      if (next.task.dependencyIds.length || next.task.parentTaskId || next.children.length) {
        const related = await readTasksByIds([taskId, ...next.children].slice(0, 100), AbortSignal.timeout(15_000)).catch(() => null);
        if (related) store.merge(related.tasks, related.relations);
      }
    } catch (failure) {
      if (failure instanceof AssistantApiError && failure.status === 404) setMissing(true);
      else setError(failure instanceof Error ? failure.message : '任务未读取，请重试。');
    } finally { reading.current = false; }
  }
  usePolling(active && !missing, () => void load());
  // 排队通常很快转为运行并产生新版本；尽早补读，避免紧接着的暂停因版本过旧而失败。
  const queuedRevision = tasks[taskId]?.status === 'queued' ? tasks[taskId].revision : null;
  useEffect(() => {
    if (!active || queuedRevision === null) return;
    const timer = window.setTimeout(() => void load(), QUEUED_REREAD_MS);
    return () => window.clearTimeout(timer);
  }, [active, queuedRevision]);
  // 请求状态变化通常伴随任务状态变化，不等下一轮定时读取。
  const requestVersion = pending ? `${pending.id}:${pending.revision}` : '';
  const seenRequest = useRef(requestVersion);
  useEffect(() => {
    if (seenRequest.current === requestVersion) return;
    seenRequest.current = requestVersion;
    if (active) void load();
  });

  async function earlier() {
    const before = progress?.before;
    if (!before || paging) return;
    setPaging(true);
    setPageError('');
    try {
      const page = await store.readDetail(taskId, before);
      setProgress(current => current?.before === before ? { events: [...current.events, ...page.events], before: page.nextEventBefore } : current);
    } catch (failure) { setPageError(failure instanceof Error ? failure.message : '更早的进展未读取，请重试。'); }
    finally { setPaging(false); }
  }

  const task = missing ? undefined : tasks[taskId] ?? detail?.task;
  if (!task) return <div className="dt-page"><DetailHead title="任务" nav={nav} /><div className="dt-scroll">
    {missing ? <Empty icon={<ListChecks aria-hidden="true" />} title="找不到这项任务">它可能已被删除，或不再对这台设备开放。</Empty>
      : error ? <LoadError message={error} onRetry={() => void load()} /> : <Skeleton label="正在读取任务…" />}
  </div></div>;

  const relation = relations[taskId];
  const status = taskStatus(task, pending, relation);
  const group = taskGroup(task, pending);
  const unmet = relation?.dependencies.firstUnmet;
  const artifacts = [...detail?.artifacts ?? []].sort((a, b) => b.version - a.version);
  const events = presentTaskEvents(progress?.events ?? []);
  const run = detail?.runs[0];
  const report = task.completionReport;
  // 完成说明也可能由任务自己的执行会话提交，此时不重复列为来源会话。
  const source = report && !detail?.runs.some(item => item.sessionId === report.sessionId) ? report.sessionId : null;
  const children = (detail?.children ?? []).flatMap(id => tasks[id] ?? []);
  const project = taskProject(task, projects);
  const reason = pending ? plainSummary(pending.title)
    : ownedByParent(task) ? '这项子任务由父任务统一处理，不能单独启动或暂停。'
      : unmet && ['idle', 'queued'].includes(task.status) ? `等待「${unmet.title}」交付后执行。`
        : group === 'attention' || ['paused', 'waiting', 'cancelled'].includes(task.status) ? plainSummary(task.reason) : '';

  return <div className="dt-page">
    <DetailHead title="任务" subtitle={project} nav={nav} />
    <div className="dt-scroll dt-detail">
      {error && <LoadError message={error} onRetry={() => void load()} />}
      <section>
        <h2 className="dt-title">{task.title}</h2>
        <p className="dt-meta"><span className={`dt-tag ${status.tone}`}>{status.label}</span>更新于 {listTime(task.updatedAt)}</p>
      </section>
      {reason && <div className={`dt-note ${status.tone}`}><CircleAlert aria-hidden="true" /><span>{reason}</span></div>}
      {!!artifacts.length && <section aria-label="成果"><h3>成果</h3><div className="dt-card">
        {artifacts.map(artifact => <LinkRow key={artifact.versionId} icon={<FileText />} label={`版本 ${artifact.version} · ${artifactStatus(artifact, pending)}`} title={artifact.title}
          onOpen={() => nav.open({ kind: 'artifact', id: artifact.versionId, taskId })} />)}
      </div></section>}
      {report && <section><h3>完成说明</h3><MarkdownBody identity={`completion-report:${report.reportId}`} text={report.summary} /></section>}
      <section><h3>目标</h3><MarkdownBody identity={`task-goal:${taskId}`} text={task.goal} /></section>
      <section><h3>最近进展</h3>
        {events.length ? <ol className="dt-events">{events.map(event => <li key={event.id} className={event.tone}>
          <span>{plainSummary(event.text)}{event.count > 1 && `（${event.count} 次）`}</span><time dateTime={event.occurredAt}>{formatEventTime(event.occurredAt)}</time>
        </li>)}</ol> : <p className="dt-muted">{detail ? '还没有执行记录。' : '正在读取…'}</p>}
        {pageError && <p className="dt-error" role="alert">{pageError}</p>}
        {progress?.before && <button type="button" className="dt-link" disabled={paging} onClick={() => void earlier()}>{paging ? '正在读取…' : '更早的进展'}</button>}
      </section>
      {!!children.length && <section><h3>子任务<i>{detail?.totalChildren}</i></h3><div className="dt-card">
        {children.map(child => <LinkRow key={child.taskId} icon={<GitBranch />} label={taskStatus(child).label} title={child.title} onOpen={() => nav.open({ kind: 'task', id: child.taskId })} />)}
      </div></section>}
      {(detail?.dailyItemId || relation?.parent || unmet || source || run) && <section><h3>关联</h3><div className="dt-card">
        {relation?.parent && <LinkRow icon={<ListChecks />} label="父任务" title={relation.parent.title} onOpen={() => nav.open({ kind: 'task', id: relation.parent!.taskId })} />}
        {unmet && <LinkRow icon={<ListChecks />} label="前置任务" title={unmet.title} onOpen={() => nav.open({ kind: 'task', id: unmet.taskId })} />}
        {detail?.dailyItemId && <LinkRow icon={<CalendarCheck />} label="来自日常" title="查看日常事项" onOpen={() => nav.open({ kind: 'daily', id: detail.dailyItemId! })} />}
        {detail && source && <LinkRow icon={<MessageSquare />} label="来源会话" title="查看工作会话" onOpen={() => nav.open({ kind: 'work', id: source })} />}
        {run && <LinkRow icon={<MessageSquare />} label={`执行会话 · ${formatEventTime(run.createdAt)}`} title="查看执行过程" onOpen={() => nav.open({ kind: 'run', id: run.sessionId, taskId })} />}
      </div></section>}
    </div>
    <TaskActionBar task={task} pending={pending} control={controls[taskId]} nav={nav} store={store} fresh={detail !== null} />
  </div>;
}

function TaskActionBar({ task, pending, control, nav, store, fresh }: {
  task: Task; pending: InboxItem | undefined; control: ReturnType<DeviceTasksStore['snapshot']>['controls'][string] | undefined;
  nav: DeviceNav; store: DeviceTasksStore; fresh: boolean;
}) {
  const action = taskAction(task, pending);
  if (action.kind === 'none' && !action.hint && !control) return null;
  const sending = control?.kind === 'sending';
  return <footer className="dt-bar">
    {control?.kind === 'notice' && <p role="status">{control.message}</p>}
    {control?.kind === 'uncertain' ? <><p role="alert">没有收到操作结果，请先核对，避免重复提交。</p>
      <button type="button" className="dt-button primary" onClick={() => void store.check(task.taskId, control.revision)}>核对结果</button></>
      : action.kind === 'none' ? action.hint && <p>{action.hint}</p>
        : action.kind === 'inbox' ? <button type="button" className="dt-button primary" onClick={() => nav.open({ kind: 'inbox', id: action.requestId })}>{action.label}</button>
          : action.kind === 'parent' ? <button type="button" className="dt-button" onClick={() => nav.open({ kind: 'task', id: action.taskId })}>查看父任务</button>
            : <button type="button" className={`dt-button${action.action === 'pause' ? '' : ' primary'}`} disabled={!nav.writable || sending || !fresh}
              onClick={() => void store.control(task, action.action)}>{sending ? '正在提交…' : action.label}</button>}
  </footer>;
}

function artifactStatus(artifact: ArtifactVersion, pending?: InboxItem): string {
  if (artifact.status === 'accepted') return '已接受';
  if (artifact.status === 'changes') return '已要求修改';
  return pending?.kind === 'review' && pending.artifactVersionId === artifact.versionId ? '待验收' : '已提交';
}

function ArtifactPage({ versionId, taskId, active, nav, pending }: { versionId: string; taskId: string; active: boolean; nav: DeviceNav; pending: InboxItem | undefined }) {
  const online = useMobileWritable();
  const [value, setValue] = useState<{ version: ArtifactVersion; content: string } | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  // 版本正文不会改变，但验收结论会随请求变化。
  const pendingId = pending?.id;
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setError('');
    void readArtifact(versionId, controller.signal).then(result => { if (!controller.signal.aborted) setValue(result); },
      (failure: unknown) => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '成果未读取，请重试。'); });
    return () => controller.abort();
  }, [versionId, active, online, pendingId, attempt]);

  const reviewId = pending?.kind === 'review' && pending.artifactVersionId === versionId ? pending.id : null;
  return <div className="dt-page">
    <DetailHead title="成果" subtitle={value ? `版本 ${value.version.version} · ${artifactStatus(value.version, pending)}` : undefined} nav={nav} />
    <div className="dt-scroll dt-detail">
      {error && <LoadError message={error} onRetry={() => setAttempt(count => count + 1)} />}
      {!value && !error && <Skeleton label="正在读取成果…" />}
      {value && <>
        <h2 className="dt-title">{value.version.title}</h2>
        {value.version.feedback && <div className="dt-note"><span>修改意见：{value.version.feedback}</span></div>}
        <MarkdownBody identity={`artifact:${versionId}`} text={value.content} />
      </>}
    </div>
    {reviewId && <footer className="dt-bar"><button type="button" className="dt-button primary" onClick={() => nav.open({ kind: 'inbox', id: reviewId })}>去验收</button></footer>}
    {!reviewId && value && <footer className="dt-bar"><button type="button" className="dt-button" onClick={() => nav.open({ kind: 'task', id: taskId })}>查看任务</button></footer>}
  </div>;
}
