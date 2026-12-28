import { useCallback, useEffect, useState, useRef, type ReactNode } from 'react';
import { UserRound, Search, Plus, Pause, Play, CircleX, Trash2, ChevronDown, ChevronRight, Folder, LoaderCircle, CircleAlert, CheckCircle2, ArrowRight, ArrowLeft, CalendarPlus, CircleDashed, MessageSquare, Terminal, X } from 'lucide-react';
import { type Task, type TaskDetail, type TaskControl, type HumanRequest, type RunSnapshot } from '@multivac/contracts';
import { newCommandId } from '../../data/command-id.js';
import { useConfirm } from '../../components/confirm-card.js';
import { PageSkeleton } from '../../components/page-skeleton.js';
import { ScrollArea } from '../../components/scroll-area.js';
import { Tooltip } from '../../components/tooltip.js';
import { ManagementPageActions } from '../../app/management-layout.js';
import { useDeletedProjects, useNamedWorkspaces, useWorkspaces } from '../workspace/workspace-sessions-provider.js';
import { agentName, useAgents } from '../agents/use-agents.js';
import { useProcesses, useRuns } from '../runs/runs-provider.js';
import { RunStateBadge, activeRunStates, recentToolAge, runElapsed } from '../runs/run-presentation.js';
import { ProcessRailDetail, ProcessRailList, useProcessStop } from '../runs/process-rail.js';
import { useSchedules } from '../schedules/use-schedules.js';
import { ScheduleEditorHost, ScheduleRailDetail, ScheduleRailList } from '../schedules/schedule-rail.js';
import { useTasks, type PanelRange } from './tasks-provider.js';
import { useTaskRequests } from './task-requests-provider.js';
import { TaskInspectorContent } from './task-inspector.js';
import { TaskFilter } from './task-filter.js';
import { TaskIconButton } from './task-icon-button.js';
import { TaskRelationOverview, TaskRelations } from './task-relations.js';
import { useObjectOpener } from '../assistant/object-links.js';
import { TaskTreeList } from './task-tree-list.js';
import { NewTaskDialog } from './new-task-dialog.js';
import { RADAR_GROUPS, radarGroup, taskColumn, taskLabel, matchesTask, type RadarGroup } from './task-panel-state.js';

/** 卡片上待你处理的请求直接说明要做什么，不再另用状态标签和摘要重复表达。 */
const PENDING_ACTIONS: Record<HumanRequest['kind'], string> = { review: '验收成果', clarification: '回答问题', recovery: '确认恢复', authorization: '处理授权' };
const GROUP_ICONS = { attention: CircleAlert, running: LoaderCircle, upcoming: CircleDashed, done: CheckCircle2 } satisfies Record<RadarGroup, unknown>;
const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';
const abnormalTask = (task: Task) => ['failed', 'recovery'].includes(task.status);
/** 人工回应待继续时仍可保持暂停，不把慢准入当成已开始执行。 */
const pendingHumanResume = (task: Task) => Boolean(task.humanResumeIntent && task.pauseSource === 'human' && ['paused', 'waiting'].includes(task.status));

/** 旧的“运行 / 定时安排”入口落到任务页后，滚动并聚焦到对应区域。 */
export interface TaskPanelFocus { id: number; target: 'running' | 'schedules' }
/** 侧栏默认展示进程与定时安排；点开安排或进程时在原位替换为详情。任务详情由任务仓库的选中项驱动。 */
type LocalRail = { kind: 'schedule'; id: string } | { kind: 'process'; id: string };
type RailView = { kind: 'overview' } | { kind: 'task'; id: string } | LocalRail;
/** 执行中的一行：活跃运行与任务对象可能只有其一（运行先于任务列表读到，或运行快照尚未返回）。 */
interface RunningEntry { id: string; task: Task | undefined; run: RunSnapshot | undefined }

/**
 * 任务页：左侧按“需要你处理 / 执行中 / 待开始 / 已完成”行动优先排列，
 * 右侧常驻运行中进程与定时安排，点开对象时在侧栏原位展示详情。
 */
export function TaskPanel({ active, focus, onOpenSession, onInbox, onSelectionChange }: {
  active: boolean; focus?: TaskPanelFocus | null;
  onOpenSession: (id: string) => void; onInbox: (id: string | null) => void; onSelectionChange?: (id: string | null) => void;
}) {
  const { store, tasks: cachedTasks, pages, selected, loading, error, openVersion, relations } = useTasks();
  const { requests, error: requestError, store: requestStore } = useTaskRequests();
  const runs = useRuns();
  const { store: processes } = useProcesses();
  const taskById = new Map(cachedTasks.map((task) => [task.taskId, task]));
  const panelIds = [...new Set([...pages.unfinished.ids, ...pages.finished.ids])];
  const tasks = panelIds.flatMap((id) => { const task = taskById.get(id); return task ? [task] : []; });
  const confirm = useConfirm();
  const panelRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLElement>(null);
  const inspectorRef = useRef<HTMLElement>(null);
  const railDetailRef = useRef<HTMLDivElement>(null);
  const { workspaces, ensureLoaded } = useWorkspaces();
  const namedWorkspaces = useNamedWorkspaces();
  const deletedProjects = useDeletedProjects();
  const agents = useAgents();
  const [query, setQuery] = useState('');
  const [handling, setHandling] = useState('all');
  const [project, setProject] = useState('all');
  const [doneOpen, setDoneOpen] = useState(false);
  const [seenOpen, setSeenOpen] = useState(0);
  const opening = seenOpen !== openVersion;
  const [creating, setCreating] = useState(false);
  const [creatingParent, setCreatingParent] = useState<Task | null>(null);
  const [sources, setSources] = useState<string[]>([]);
  // 完整详情覆盖整个任务区域，左侧分组与侧栏保持挂载以保留筛选、滚动与分页。
  const [expanded, setExpanded] = useState(false);
  const [local, setLocal] = useState<LocalRail | null>(null);
  const openObject = useObjectOpener();
  const navigation = useRef(0);
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [notice, setNotice] = useState('');
  const [detailError, setDetailError] = useState('');
  const [detailAttempt, setDetailAttempt] = useState(0);
  const [progressLoading, setProgressLoading] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [runPending, setRunPending] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);
  const [attachmentBlocks, setAttachmentBlocks] = useState<ReadonlySet<string>>(() => new Set());
  const attachmentStatus = useCallback((taskId: string, blocked: boolean) => setAttachmentBlocks(current => {
    if (current.has(taskId) === blocked) return current;
    const next = new Set(current);
    if (blocked) next.add(taskId); else next.delete(taskId);
    return next;
  }), []);
  // 打开详情时记下触发它的行，关闭后把焦点还给它；行已重渲染时按选择器找回同一对象。
  const railTrigger = useRef<{ element: HTMLElement | null; selector: string } | null>(null);
  const focusDetail = useRef(false);
  const schedules = useSchedules({ active, query: opening ? '' : query });
  const processStop = useProcessStop(railRef);

  const chosen = selected ? taskById.get(selected) : undefined;
  // 安排详情跟随安排模型的选中项：新建、核对回执后自动选中的安排同样在侧栏原位展开。
  const rail: RailView = chosen ? { kind: 'task', id: chosen.taskId }
    : schedules.selected ? { kind: 'schedule', id: schedules.selected }
    : local?.kind === 'process' ? local : { kind: 'overview' };
  const railKey = rail.kind === 'overview' ? 'overview' : `${rail.kind}:${rail.id}`;

  useEffect(() => { if (active) { store?.ensure(); void ensureLoaded().catch(() => undefined); } }, [active, store, ensureLoaded]);
  useEffect(() => {
    if (!active || !store) return;
    store.setFilter(opening ? {} : {
      ...(handling !== 'all' ? { humanOnly: handling === 'human' } : {}),
      ...(query.trim() ? { query: query.trim() } : {}),
      ...(project !== 'all' ? { projectId: project } : {}),
    });
  }, [active, store, query, project, handling, opening]);
  // 进入任务页立即补读运行与进程，不等下一个轮询周期；执行中时长按秒推进。
  useEffect(() => {
    if (!active) return;
    void runs.store.refresh();
    void processes.refresh();
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active, runs.store, processes]);
  useEffect(() => {
    if (!openVersion) return;
    setQuery(''); setProject('all'); setHandling('all'); setSeenOpen(openVersion);
    const task = store?.snapshot().selected ? store.snapshot().tasks.find((item) => item.taskId === store.snapshot().selected) : null;
    if (task && ['done', 'cancelled'].includes(task.status)) setDoneOpen(true);
  }, [openVersion]);
  useEffect(() => { onSelectionChange?.(selected); }, [selected, onSelectionChange]);
  // 任务详情与安排、进程详情共用侧栏，选中任务时收起本地详情。
  useEffect(() => { if (selected) { setLocal(null); schedules.select(null); } else setExpanded(false); }, [selected]);
  useEffect(() => { if (schedules.selected && store?.snapshot().selected) { ++navigation.current; setSources([]); store.select(null); } }, [schedules.selected]);
  // 完整详情与侧栏详情共用滚动容器；展开时回到顶部。
  useEffect(() => { if (expanded) inspectorRef.current?.scrollTo({ top: 0 }); }, [expanded]);
  useEffect(() => {
    if (!focusDetail.current) return;
    focusDetail.current = false;
    requestAnimationFrame(() => (rail.kind === 'task' ? inspectorRef.current : railDetailRef.current)?.focus({ preventScroll: true }));
  }, [railKey]);
  useEffect(() => {
    let current = true;
    setDetail(null); setDetailError('');
    if (!chosen || !store) return;
    void store.detail(chosen.taskId).then((value) => { if (current) setDetail(value); }).catch((failure) => { if (current) setDetailError(failure instanceof Error ? failure.message : '详情未读取。'); });
    return () => { current = false; };
  }, [chosen?.taskId, chosen?.revision, store, detailAttempt]);

  // 运行快照比任务列表更新得勤：活跃运行集合变化时补读任务，避免任务停留在已过期的分组里。
  const runItems = runs.data?.items.filter((item) => activeRunStates.has(item.state)) ?? [];
  const runKey = runs.data ? runItems.map((item) => `${item.taskId}:${item.revision}:${item.state}`).join(',') : null;
  const lastRunKey = useRef<string | null>(null);
  useEffect(() => {
    if (!active || runKey === null) return;
    if (lastRunKey.current !== null && lastRunKey.current !== runKey) store?.reconcile();
    lastRunKey.current = runKey;
  }, [active, runKey, store]);

  // 旧入口（运行、定时安排）映射到任务页后，把视线带到对应区域。
  useEffect(() => {
    if (!active || !focus) return;
    if (focus.target === 'schedules' && rail.kind !== 'overview') { store?.select(null); setLocal(null); schedules.select(null); }
    const frame = requestAnimationFrame(() => {
      const target = panelRef.current?.querySelector<HTMLElement>(focus.target === 'schedules' ? '[data-rail-section="schedules"]' : '[data-group="running"]');
      target?.scrollIntoView({ block: 'nearest' });
      target?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [active, focus?.id]);

  const filtered = !opening && (!!query.trim() || project !== 'all' || handling !== 'all');
  const passes = (task: Task) => (opening || handling === 'all' || !!task.humanOnly === (handling === 'human')) && matchesTask(task, opening ? '' : query, opening ? 'all' : project, 'all', requests);
  const matching = tasks.filter(passes);
  const runByTask = new Map(runItems.map((item) => [item.taskId, item]));
  const groups: Record<RadarGroup, Task[]> = { attention: [], running: [], upcoming: [], done: [] };
  for (const task of matching) groups[radarGroup(task, requests, runByTask.has(task.taskId))].push(task);
  // 执行中先按运行快照排列；运行先于任务列表读到时，未筛选时仍展示，读到任务后按筛选核对。
  const grouped = new Set(groups.running.map((task) => task.taskId));
  const running: RunningEntry[] = [
    ...runItems.flatMap((run) => {
      const task = taskById.get(run.taskId);
      const shown = grouped.has(run.taskId) || !filtered || (!!task && passes(task));
      return shown ? [{ id: run.taskId, task, run }] : [];
    }),
    ...groups.running.filter((task) => !runByTask.has(task.taskId)).map((task) => ({ id: task.taskId, task, run: undefined })),
  ];
  // 筛选后不再可见的任务收起详情；执行中的行来自运行快照，同样算可见。
  const visibleSelected = !selected || opening || matching.some((task) => task.taskId === selected) || running.some((entry) => entry.id === selected);
  useEffect(() => { if (!loading && !visibleSelected) store?.select(null); }, [loading, visibleSelected, store]);
  const projectName = (task: Task) => namedWorkspaces?.find((workspace) => workspace.project?.projectId === task.projectId)?.name ?? (task.projectId ? '项目已失效' : '日常');
  const hasPending = (task: Task) => requests.some((request) => request.taskId === task.taskId && request.status === 'pending');
  // 摘要只补充行上尚未表达的信息：待验收与待授权已由动作说明，执行中只看下一步，常规过程说明留在详情。
  const summary = (task: Task) => {
    const pending = requests.find((request) => request.taskId === task.taskId && request.status === 'pending');
    if (pending) return ['review', 'authorization'].includes(pending.kind) ? '' : pending.question;
    if (['failed', 'recovery', 'paused', 'cancelled', 'waiting'].includes(task.status)) return task.reason;
    const dependencies = relations[task.taskId]?.dependencies;
    if (task.status === 'queued' && dependencies && dependencies.done < dependencies.total) {
      const count = dependencies.total - dependencies.done;
      return `等待「${dependencies.firstUnmet?.title ?? '前置任务'}」进入审核中或已完成${count > 1 ? `，另有 ${count - 1} 项` : ''}`;
    }
    if (task.status === 'queued') return task.reason;
    if (task.status === 'running') return task.nextStep;
    return task.status === 'idle' && task.goal.trim() !== task.title.trim() ? task.goal : '';
  };

  async function act(task: Task, action: TaskControl['action']) {
    if (busy) return;
    if ((action === 'start' || action === 'resume') && attachmentBlocks.has(task.taskId)) {
      setNotice('附件变更尚未完成，请等待上传结束，或重试、取消失败的上传。');
      return;
    }
    if (action === 'cancel') {
      // 取消后任务进入终态不能恢复，先确认。
      setNotice('');
      await confirm({
        title: `取消「${task.title}」`, tone: 'danger', icon: CircleX,
        description: task.status === 'running' ? '正在进行的执行会停止，任务转为已取消，之后不能恢复。' : '任务转为已取消，之后不能恢复。',
        confirmLabel: '取消任务', cancelLabel: '保留任务',
        fallbackFocus: () => panelRef.current,
        action: () => store!.control(task, action),
      });
      return;
    }
    setBusy(task.taskId); setNotice('');
    try { await store!.control(task, action); }
    catch (failure) { setNotice(failure instanceof Error ? failure.message : '操作未执行。'); }
    finally { setBusy(null); }
  }
  /** 执行中的暂停沿用运行快照的版本；结果以服务端回读为准，失败时保留原因。 */
  async function pauseRun(run: RunSnapshot) {
    if (runPending) return;
    setRunPending(run.taskId); setNotice('');
    try { await store!.control(run, 'pause'); }
    catch (failure) { setNotice(failure instanceof Error ? failure.message : '暂停结果尚未确认，请核对运行状态。'); }
    finally { setRunPending(null); void runs.store.refresh(); }
  }
  async function earlierProgress() {
    const taskId = chosen?.taskId;
    const before = detail?.nextEventBefore;
    if (!store || !taskId || !before || progressLoading === taskId) return;
    setProgressLoading(taskId); setDetailError('');
    try {
      const page = await store.detail(taskId, before);
      if (page.nextEventBefore !== null && (!page.events.length || page.nextEventBefore >= before)) {
        throw new Error('进展分页未正常推进，请重试。');
      }
      setDetail((current) => current?.task.taskId === taskId && current.nextEventBefore === before
        ? { ...current, events: [...current.events, ...page.events], nextEventBefore: page.nextEventBefore } : current);
    } catch (failure) {
      if (store.snapshot().selected === taskId) setDetailError(failure instanceof Error ? failure.message : '进展未读取。');
    } finally { setProgressLoading((current) => current === taskId ? null : current); }
  }
  async function forceCancel(task: Task) {
    const scope = detail?.forceCancelScope;
    if (!scope || busy) return;
    const input = { commandId: newCommandId(), revision: task.revision, scope };
    await confirm({
      title: `强制取消「${task.title}」`, tone: 'danger', icon: CircleAlert,
      description: '任务将变为已取消，不能恢复。旧执行可能仍在运行，停止未核实前保留目录与会话占用，后台继续核对。',
      details: [`将一并取消 ${scope.count} 个未终结子任务（含全部后代）。`], confirmLabel: '强制取消',
      fallbackFocus: () => panelRef.current,
      action: () => store!.forceCancel(task.taskId, input),
    });
  }
  async function removeTask(task: Task) {
    const commandId = newCommandId();
    await confirm({
      title: `删除「${task.title}」`, tone: 'danger', icon: Trash2,
      description: '任务将从任务列表中移除，会话与成果保留。', confirmLabel: '删除任务',
      fallbackFocus: () => panelRef.current,
      action: () => store!.remove(task, commandId),
    });
  }
  async function loadMore(more: PanelRange) {
    await store!.refresh({ more });
    // 最后一页读完后按钮随之消失，焦点交还面板，避免落回页面开头。
    if (store!.snapshot().pages[more].nextOffset === null) panelRef.current?.focus({ preventScroll: true });
  }

  function remember(trigger: HTMLElement | null, selector: string) {
    railTrigger.current = { element: trigger, selector };
    focusDetail.current = true;
  }
  function selectTask(task: Task) {
    ++navigation.current;
    setSources([]);
    setNotice('');
    store!.select(task.taskId);
  }
  function openTaskRow(id: string, trigger?: HTMLElement) {
    const title = taskById.get(id)?.title;
    remember(trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null), title ? `button[aria-label="查看任务：${CSS.escape(title)}"]` : `[data-task-id="${CSS.escape(id)}"] button`);
    // 当前查询内的行直接选中；筛选外或尚未读到的任务走显式导航，保证它进入可见集合。
    const task = matching.find((item) => item.taskId === id);
    if (task) selectTask(task);
    else void navigateTask(id);
  }
  function openLocal(view: LocalRail, trigger: HTMLElement) {
    const label = trigger.getAttribute('aria-label')!;
    remember(trigger, `[data-${view.kind}-id="${CSS.escape(view.id)}"] button[aria-label="${CSS.escape(label)}"]`);
    if (selected) { ++navigation.current; setSources([]); setExpanded(false); store!.select(null); }
    setLocal(view);
    schedules.select(view.kind === 'schedule' ? view.id : null);
  }
  /** 关闭任意详情都还原侧栏总览，并把焦点交回打开它的那一行。 */
  function closeRail() {
    const trigger = railTrigger.current;
    railTrigger.current = null;
    if (selected) { ++navigation.current; setSources([]); setExpanded(false); store!.select(null); }
    setLocal(null);
    schedules.select(null);
    requestAnimationFrame(() => {
      const target = trigger?.element?.isConnected ? trigger.element : trigger ? panelRef.current?.querySelector<HTMLElement>(trigger.selector) : null;
      (target ?? panelRef.current)?.focus({ preventScroll: true });
    });
  }
  async function navigateTask(id: string, returning = false) {
    const read = ++navigation.current;
    const source = chosen?.taskId;
    setNotice('');
    try {
      await store!.open(id);
      if (read !== navigation.current || store!.snapshot().selected !== id) return;
      requestAnimationFrame(() => { if (read === navigation.current && store!.snapshot().selected === id) inspectorRef.current?.focus({ preventScroll: true }); });
      setSources((current) => returning ? current.slice(0, -1) : source && source !== id ? [...current, source] : current);
    } catch (failure) { if (read === navigation.current) setNotice(failure instanceof Error ? failure.message : '关联任务未打开。'); }
  }
  async function updateHumanOnly(task: Task, humanOnly: boolean) {
    if (busy) return;
    setBusy(task.taskId); setNotice('');
    try { await store!.update(task, { humanOnly }); }
    catch (failure) { setNotice(failure instanceof Error ? failure.message : '标记保存失败，请重试。'); }
    finally { setBusy(null); }
  }
  async function updateToolAutoReview(task: Task, toolAutoReviewEnabled: boolean) {
    if (busy) return;
    setBusy(task.taskId); setNotice('');
    try { await store!.update(task, { toolAutoReviewEnabled }); }
    catch (failure) { setNotice(failure instanceof Error ? failure.message : '工具自动审核设置保存失败，请重试。'); }
    finally { setBusy(null); }
  }
  async function confirmHumanCompletion(task: Task) {
    if (busy) return;
    setBusy(task.taskId); setNotice('');
    try { await store!.confirmHumanCompletion(task); }
    catch (failure) { setNotice(failure instanceof Error ? failure.message : '完成确认失败，请刷新后重试。'); }
    finally { setBusy(null); }
  }
  const resumable = (task: Task) => !pendingHumanResume(task) && (task.status === 'paused' || (['waiting', 'recovery'].includes(task.status) && detail?.task.taskId === task.taskId && !!detail.runs?.[0]?.stopConfirmed));
  /** 列表与详情共用动作决策：列表统一为“图标 + 简短文案”保持列齐，待处理请求直接说明要做什么。 */
  const actions = (task: Task, variant: 'list' | 'detail' = 'detail') => {
    const compact = variant === 'list';
    const pending = requests.find((request) => request.taskId === task.taskId && request.status === 'pending');
    const canResume = resumable(task);
    const button = (label: string, Icon: typeof Play, onClick: () => void, { attention = false, requiresInputs = false } = {}) => {
      const disabled = busy === task.taskId || requiresInputs && attachmentBlocks.has(task.taskId);
      if (compact && !attention) {
        return <button type="button" className="inline-link task-card-primary task-list-action" aria-label={`${label}：${task.title}`} disabled={disabled} onClick={onClick}><Icon />{label.replace(/任务$/, '')}</button>;
      }
      return <button type="button" className={compact ? 'inline-link task-card-primary attention' : 'secondary-button compact'} aria-label={`${label}：${task.title}`} disabled={disabled} onClick={onClick}><Icon />{compact ? label : label.replace(/任务$/, '')}</button>;
    };
    const primary = task.executionTaskId && !['done', 'review', 'cancelled'].includes(task.status) ? button('查看父任务执行', ArrowRight, () => { void navigateTask(task.executionTaskId!); })
        // 人工请求集中在 Inbox 处理；授权经原任务会话处理，会话未就绪时先打开任务。
        : compact && pending ? button(PENDING_ACTIONS[pending.kind], pending.kind === 'review' ? CheckCircle2 : CircleAlert, () => pending.kind === 'authorization' ? task.sessionId ? onOpenSession(task.sessionId) : openTaskRow(task.taskId) : openObject ? void openObject({ kind: 'inbox', id: pending.requestId }) : openTaskRow(task.taskId), { attention: true })
        : !compact && pending ? (pending.kind === 'authorization' && task.sessionId ? button('处理授权', CircleAlert, () => onOpenSession(task.sessionId!)) : null)
        : task.humanOnly && !['done', 'cancelled'].includes(task.status) ? button('标记完成', CheckCircle2, () => void confirmHumanCompletion(task))
        : ['idle', 'failed'].includes(task.status) ? button('启动任务', Play, () => void act(task, 'start'), { requiresInputs: true })
        : canResume ? button('继续任务', Play, () => void act(task, 'resume'), { requiresInputs: true })
        : pendingHumanResume(task) || ['queued', 'running', 'waiting'].includes(task.status) ? button('暂停任务', Pause, () => void act(task, 'pause'))
        : null;
    return compact ? <div className="task-actions compact">{primary}</div> : primary;
  };
  const resumeHint = (task: Task) => resumable(task) && !task.humanOnly && !hasPending(task)
    ? <small className="task-resume-hint">继续任务会按当前偏好补充执行额度，已有工作和历史记录保留。{task.parentTaskId && '父子任务共享补充后的额度。'}</small>
    : null;
  const management = (task: Task) => <>
    {(pendingHumanResume(task) || ['queued', 'running', 'waiting'].includes(task.status)) && <button type="button" disabled={busy === task.taskId} onClick={() => void act(task, 'pause')}><Pause />暂停任务</button>}
    {!['done', 'cancelled'].includes(task.status) && <button type="button" className="task-cancel-action" aria-label={`取消任务：${task.title}`} disabled={busy === task.taskId} onClick={() => void act(task, 'cancel')}><CircleX />取消任务</button>}
    {detail?.task.taskId === task.taskId && detail.task.revision === task.revision && detail.forceCancelScope && <button type="button" className="task-cancel-action" aria-label={`强制取消：${task.title}`} disabled={busy === task.taskId} onClick={() => void forceCancel(task)}><CircleAlert />强制取消</button>}
    <Tooltip content={['idle', 'paused', 'failed', 'done', 'cancelled'].includes(task.status) ? '删除任务' : '请先取消任务并等待执行停止'}><button type="button" className="task-cancel-action" aria-label={`删除任务：${task.title}`} disabled={busy === task.taskId || !['idle', 'paused', 'failed', 'done', 'cancelled'].includes(task.status)} onClick={() => void removeTask(task)}><Trash2 />删除任务</button></Tooltip>
  </>;
  const status = (task: Task) => {
    const label = taskLabel(task, requests);
    return <span className={`task-status ${taskColumn(task, requests)} ${abnormalTask(task) ? 'danger' : ''}`}>{label}</span>;
  };
  const tree = (items: readonly Task[]) => <TaskTreeList agents={agents} visible={items} selected={selected} projectName={projectName} summary={summary} actions={(task) => actions(task, 'list')} onOpen={(id) => openTaskRow(id)} status={status} />;

  /** 执行中一行：已用时与最近工具只在运行快照提供时展示，暂停沿用运行控制，进入现场打开执行会话。 */
  const runningRow = ({ id, task, run }: RunningEntry) => {
    const title = task?.title ?? run?.title ?? id;
    const detailText = run?.reason || (task ? summary(task) : '');
    const openable = run ? run.taskAvailable : true;
    return <article key={id} className={`task-run-row ${run?.anomaly ? 'stalled' : ''} ${selected === id ? 'selected' : ''}`} data-task-id={id}>
      <Tooltip content={openable ? undefined : '任务已不可用'}><button type="button" className="task-run-open" aria-label={`查看任务：${title}`} aria-pressed={selected === id} disabled={!openable} onClick={(event) => openTaskRow(id, event.currentTarget)}>
        <strong title={title}>{title}{task?.humanOnly && <small>我来处理</small>}</strong>
        {detailText && <span title={detailText}>{detailText}</span>}
      </button></Tooltip>
      {run && !task?.forceCancellation ? <RunStateBadge item={run} /> : task && status(task)}
      <dl className="task-run-facts">
        {run && runs.data && (run.elapsedMs !== null || run.startedAt) && <div><dt>已用时</dt><dd>{runElapsed(run, runs.data.observedAt, now)}</dd></div>}
        {run?.lastTool && <div><dt>最近工具</dt><dd><Terminal aria-hidden="true" /><span title={run.lastTool}>{run.lastTool}</span>{run.lastToolAt && <small title={new Date(run.lastToolAt).toLocaleString()}>{recentToolAge(run.lastToolAt, now)}</small>}</dd></div>}
      </dl>
      <div className="task-run-actions">
        {run ? run.canPause && <button type="button" className="secondary-button compact" aria-label={`暂停：${title}`} disabled={runPending === id} onClick={() => void pauseRun(run)}><Pause aria-hidden="true" />{runPending === id ? '提交中…' : '暂停'}</button>
          : task && ['running', 'queued', 'waiting'].includes(task.status) && <button type="button" className="secondary-button compact" aria-label={`暂停：${title}`} disabled={busy === id} onClick={() => void act(task, 'pause')}><Pause aria-hidden="true" />暂停</button>}
        {run?.sessionAvailable && run.sessionId && <button type="button" className="secondary-button compact" aria-label={`进入现场：${title}`} onClick={() => onOpenSession(run.sessionId!)}><MessageSquare aria-hidden="true" />进入现场</button>}
      </div>
    </article>;
  };

  const tasksReady = !(loading && !tasks.length);
  const total = pages.unfinished.total + pages.finished.total;
  const more = pages.unfinished.nextOffset !== null ? '+' : '';
  const pagination = (range: PanelRange) => pages[range].nextOffset !== null && <div className="task-list-footer">
    <button type="button" className="secondary-button compact" disabled={loading} onClick={() => void loadMore(range)}>{loading && <LoaderCircle className="spin" aria-hidden="true" />}加载更多任务</button>
  </div>;
  const groupBody: Record<RadarGroup, ReactNode> = {
    attention: groups.attention.length ? tree(groups.attention) : null,
    running: running.length ? <div className="task-run-list">{running.map(runningRow)}</div> : null,
    upcoming: groups.upcoming.length ? tree(groups.upcoming) : null,
    done: groups.done.length ? tree(groups.done) : null,
  };
  const groupCount: Record<RadarGroup, string> = {
    attention: `${groups.attention.length}${more}`, running: runs.data ? String(running.length) : `${running.length}${more}`,
    upcoming: `${groups.upcoming.length}${more}`, done: `${groups.done.length}${pages.finished.nextOffset !== null ? '+' : ''}`,
  };
  const emptyLine = (id: RadarGroup) => {
    // 首次运行快照返回前不能把未知状态说成“没有执行中的任务”。
    if (id === 'running' && !runs.data) return runs.error ? null : <p className="task-group-empty loading-reveal" role="status">正在读取运行状态…</p>;
    return null;
  };

  const renderGroup = ({ id, label }: typeof RADAR_GROUPS[number]) => {
    const Icon = GROUP_ICONS[id];
    const collapsible = id === 'done';
    const open = !collapsible || doneOpen;
    const body = groupBody[id];
    const runningPending = id === 'running' && !runs.data;
    const runningError = id === 'running' && Boolean(runs.error);
    if (!body && !runningPending && !runningError && !(collapsible && pages.finished.nextOffset !== null)) return null;
    return <section key={id} className={`task-group ${id}`} aria-label={label} data-group={id} tabIndex={-1} {...(id === 'running' ? { 'aria-busy': runs.loading } : {})}>
      <h2 className="task-group-heading">
        {collapsible ? <button type="button" className="task-group-toggle" aria-expanded={doneOpen} onClick={() => setDoneOpen(!doneOpen)}>
          <Icon aria-hidden="true" />{label}<span className="task-group-count">{groupCount[id]}</span>
          {doneOpen ? <ChevronDown className="task-group-chevron" aria-hidden="true" /> : <ChevronRight className="task-group-chevron" aria-hidden="true" />}
        </button> : <><Icon aria-hidden="true" className={id === 'running' && running.length ? 'spin' : undefined} />{label}<span className="task-group-count">{groupCount[id]}</span></>}
      </h2>
      {runningError && <p className="task-group-alert" role="alert">{runs.error}<button type="button" className="inline-link" onClick={() => void runs.store.refresh()}>重试读取运行状态</button></p>}
      {open && (body ?? (runningPending ? emptyLine(id) : null))}
      {collapsible && open && pagination('finished')}
    </section>;
  };

  if (!store) return null;
  return <div ref={panelRef} tabIndex={-1} className="task-panel" onKeyDown={(event) => {
    // 详情内的 Esc 一步还原侧栏；输入框、弹层和已处理的 Esc 不拦截。
    if (event.key !== 'Escape' || event.defaultPrevented || rail.kind === 'overview') return;
    const target = event.target as Element;
    if (target.closest(EDITABLE) || target.closest('[role="dialog"], [aria-modal="true"], [role="menu"]')) return;
    event.preventDefault(); event.stopPropagation(); closeRail();
  }}>
    <ManagementPageActions>
      <div className="task-panel-toolbar">
        <label className="task-panel-search"><Search /><input aria-label="搜索任务" placeholder="搜索任务与安排" maxLength={200} value={query} onChange={(event) => setQuery(event.target.value)} /></label>
        <div className="task-panel-filters" role="group" aria-label="任务筛选">
          <TaskFilter label="项目" name="任务项目筛选" icon={Folder} value={project} onChange={setProject} options={[{ id: 'all', label: '全部项目' }, ...(workspaces?.filter((workspace) => workspace.project).map((workspace, index) => ({ id: workspace.project!.projectId, label: workspace.name, divider: index === 0 })) ?? []), { id: 'daily', label: '日常' },
            ...(deletedProjects ?? []).filter(({ projectId }) => tasks.some((task) => task.projectId === projectId)).map((deleted, index) => ({ id: deleted.projectId, label: `${deleted.name}（已删除）`, divider: index === 0 }))]} />
          <TaskFilter label="处理方式" name="任务处理方式" icon={UserRound} value={handling} onChange={setHandling} options={[{ id: 'all', label: '全部任务' }, { id: 'human', label: '我来处理' }, { id: 'agent', label: 'Agent 处理' }]} />
        </div>
        <div className="task-panel-tools">
          <Tooltip content={schedules.context ? undefined : '正在读取安排配置'}><button type="button" className="secondary" disabled={!schedules.context || schedules.locked} onClick={() => schedules.openEditor(null)}><CalendarPlus />新建定时</button></Tooltip>
          <button type="button" className="primary" onClick={() => { setCreatingParent(null); setCreating(true); }}><Plus />新建任务</button>
        </div>
      </div>
    </ManagementPageActions>
    {(notice || error || requestError) && <div className="task-panel-error" role="alert">
      <span>{notice || error || requestError}</span>
      {error && <button type="button" className="inline-link" disabled={loading} onClick={() => void store.refresh({ resetCache: true })}>重试读取任务</button>}
      {requestError && <button type="button" className="inline-link" onClick={() => void requestStore?.refresh().catch(() => undefined)}>重试读取请求</button>}
    </div>}
    <div className={`task-panel-layout ${rail.kind !== 'overview' ? 'inspecting' : ''}`}>
      <ScrollArea className="task-panel-main" fade aria-busy={loading}>
        {!tasksReady ? <PageSkeleton variant="list" label="正在读取任务…" /> : <>
          {filtered && !loading && runs.data && !matching.length && !running.length && <p className="task-empty"><Search />没有符合筛选条件的任务</p>}
          {!filtered && !loading && runs.data && !matching.length && !running.length && !runs.error && (
            <div className="task-empty-state">
              <span className="task-empty-state-icon" aria-hidden="true"><CheckCircle2 size={20} strokeWidth={1.75} /></span>
              <strong>还没有任务</strong>
              <p>把需要持续推进的工作记在这里，交给 Agent 或自己逐步完成。</p>
              <button type="button" className="secondary-button" onClick={() => { setCreatingParent(null); setCreating(true); }}><Plus size={15} aria-hidden="true" />新建任务</button>
            </div>
          )}
          {RADAR_GROUPS.map(group => group.id !== 'done' && renderGroup(group))}
          {pagination('unfinished')}
          {RADAR_GROUPS.map(group => group.id === 'done' && renderGroup(group))}
          <p className="sr-only"><span aria-label="任务数量">当前显示 {matching.length} / {total} 个任务</span>{total > matching.length && <span>，还有 {total - matching.length} 个未加载</span>}</p>
        </>}
      </ScrollArea>
      <section ref={railRef} className={`task-rail ${rail.kind}`} aria-label="运行与定时">
        {rail.kind === 'overview' && <ScrollArea className="task-rail-overview" fade>
          <ProcessRailList stop={processStop} onOpen={(id, trigger) => openLocal({ kind: 'process', id }, trigger)} onOpenTask={(id, trigger) => openTaskRow(id, trigger)} onOpenSession={onOpenSession} />
          <ScheduleRailList model={schedules} searching={!!query.trim()} onOpen={(id, trigger) => openLocal({ kind: 'schedule', id }, trigger)} onCreate={() => schedules.openEditor(null)} />
        </ScrollArea>}
        {rail.kind === 'process' && <div ref={railDetailRef} tabIndex={-1} className="task-rail-detail">
          <ScrollArea className="task-rail-detail-scroll" fade>
            <ProcessRailDetail processId={rail.id} stop={processStop} onClose={closeRail} onOpenTask={(id, trigger) => openTaskRow(id, trigger)} onOpenSession={onOpenSession} />
          </ScrollArea>
        </div>}
        {rail.kind === 'schedule' && <div ref={railDetailRef} tabIndex={-1} className="task-rail-detail">
          <ScrollArea className="task-rail-detail-scroll" fade>
            <ScheduleRailDetail model={schedules} onClose={closeRail} onSession={onOpenSession} onInbox={onInbox} />
          </ScrollArea>
        </div>}
        {/* 完整详情覆盖整个任务区域，Esc 或“返回任务”一步关闭；左侧分组在下方保持挂载。 */}
        {chosen && <ScrollArea className={expanded ? 'task-inspector-scroll task-detail-page-scroll' : 'task-inspector-scroll'} fade>
          <aside ref={inspectorRef} tabIndex={-1} className={`task-inspector ${expanded ? 'task-detail-page' : ''}`} aria-label="任务详情">
            <TaskInspectorContent key={chosen.taskId} layout={expanded ? 'page' : 'peek'} task={chosen} detail={detail?.task.taskId === chosen.taskId ? detail : null} requests={requests} project={projectName(chosen)} agent={agentName(agents, chosen.agentId)}
              back={sources.length > 0 && <button type="button" className="task-relation-back" onClick={() => void navigateTask(sources[sources.length - 1]!, true)}><ArrowLeft aria-hidden="true" />返回「{taskById.get(sources[sources.length - 1]!)?.title ?? '来源任务'}」</button>}
              navigation={<TaskIconButton label="关闭任务详情" onClick={closeRail}><X /></TaskIconButton>}
              actions={actions(chosen)} hint={resumeHint(chosen)} management={management(chosen)}
              parent={chosen.parentTaskId && <button type="button" className="task-page-parent" onClick={() => void navigateTask(chosen.parentTaskId!)}>{taskById.get(chosen.parentTaskId)?.title ?? relations[chosen.taskId]?.parent?.title ?? '查看父任务'}</button>}
              onExpand={() => setExpanded(true)}
              onClose={closeRail}
              relationOverview={<TaskRelationOverview task={chosen} onOpen={(id) => void navigateTask(id)} onExpand={() => setExpanded(true)} />}
              relations={<TaskRelations key={chosen.taskId} task={chosen} onOpen={(id) => void navigateTask(id)} onCreateChild={() => { setCreatingParent(chosen); setCreating(true); }} />}
              error={detailError} retry={() => setDetailAttempt((attempt) => attempt + 1)} earlier={() => void earlierProgress()} loadingEarlier={progressLoading === chosen.taskId}
              onAttachmentsBlocked={attachmentStatus} humanOnlyBusy={busy === chosen.taskId} onHumanOnly={(humanOnly) => void updateHumanOnly(chosen, humanOnly)} onToolAutoReview={(enabled) => void updateToolAutoReview(chosen, enabled)} onOpenSession={onOpenSession} onPriority={(priority) => void store.update(chosen, { priority }).catch((failure) => setNotice(failure.message))} />
          </aside>
        </ScrollArea>}
      </section>
    </div>
    {creating && <NewTaskDialog {...(creatingParent ? { parentTask: creatingParent } : {})} initialProjectId={project} projects={workspaces?.filter((workspace) => workspace.project).map((workspace) => ({ id: workspace.project!.projectId, name: workspace.name })) ?? []} onClose={() => { setCreating(false); setCreatingParent(null); }} onCreated={(task) => { setCreating(false); setCreatingParent(null); void navigateTask(task.taskId); }} />}
    <ScheduleEditorHost model={schedules} />
  </div>;
}
