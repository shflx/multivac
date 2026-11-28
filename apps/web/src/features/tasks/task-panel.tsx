import { useCallback, useEffect, useState, useRef, type CSSProperties } from 'react';
import { UserRound, Columns3, List, Search, Plus, X, Play, Pause, CircleX, Trash2, ChevronDown, ChevronUp, Folder, CircleDashed, LoaderCircle, CircleAlert, CheckCircle2, ArrowRight, ArrowLeft, CornerDownRight } from 'lucide-react';
import { type Task, type TaskDetail, type TaskControl, type TaskViewStatus, type HumanRequest } from '@multivac/contracts';
import { useConfirm } from '../../components/confirm-card.js';
import { ManagementPageActions } from '../../app/management-layout.js';
import { useWorkspaces } from '../workspace/workspace-sessions-provider.js';
import { agentName, useAgents } from '../agents/use-agents.js';
import { useTasks } from './tasks-provider.js';
import { useTaskRequests } from './task-requests-provider.js';
import { TaskInspectorContent } from './task-inspector.js';
import { TaskFilter } from './task-filter.js';
import { TaskIconButton } from './task-icon-button.js';
import { TaskRelationOverview, TaskRelations } from './task-relations.js';
import { useObjectOpener } from '../assistant/object-links.js';
import { TaskTreeList } from './task-tree-list.js';
import { TaskChildProgress } from './task-child-progress.js';
import { TaskAssignee } from './task-assignee.js';
import { NewTaskDialog } from './new-task-dialog.js';
import { TASK_COLUMNS, STATUS_ICONS, columnLabel, taskColumn, taskLabel, splitCompleted, matchesTask, taskDropAction, reorderTasks, type TaskColumn } from './task-panel-state.js';

const STATUS_TONES: Partial<Record<TaskColumn, string>> = { running: 'info', waiting: 'warn', review: 'info', done: 'success' };
/** 卡片上待你处理的请求直接说明要做什么，不再另用状态标签和摘要重复表达。 */
const PENDING_ACTIONS: Record<HumanRequest['kind'], string> = { review: '验收成果', clarification: '回答问题', recovery: '确认恢复', authorization: '处理授权' };
const abnormalTask = (task: Task) => ['failed', 'recovery'].includes(task.status);
/** 人工回应待继续时仍可保持暂停，不把慢准入当成已开始执行。 */
const pendingHumanResume = (task: Task) => Boolean(task.humanResumeIntent && task.pauseSource === 'human' && ['paused', 'waiting'].includes(task.status));
export function TaskPanel({ active, onOpenSession, onSelectionChange }: { active: boolean; onOpenSession: (id: string) => void; onSelectionChange?: (id: string | null) => void }) {
  const { store, tasks: cachedTasks, panelIds, selected, total, nextOffset, loading, error, openVersion, relations } = useTasks();
  const { requests, error: requestError, store: requestStore } = useTaskRequests();
  const taskById = new Map(cachedTasks.map((task) => [task.taskId, task]));
  const tasks = panelIds.flatMap((id) => { const task = taskById.get(id); return task ? [task] : []; });
  const confirm = useConfirm();
  const panelRef = useRef<HTMLDivElement>(null);
  const inspectorRef = useRef<HTMLElement>(null);
  const { workspaces, ensureLoaded } = useWorkspaces();
  const agents = useAgents();
  const [query, setQuery] = useState('');
  const [handling, setHandling] = useState('all');
  const [project, setProject] = useState('all');
  const [listStatus, setListStatus] = useState('all');
  const [mode, setMode] = useState<'board' | 'list'>('board');
  const status = mode === 'list' ? listStatus : 'all';
  const [historyByMode, setHistoryByMode] = useState({ board: false, list: false });
  const history = historyByMode[mode];
  const setHistory = (value: boolean) => setHistoryByMode((previous) => ({ ...previous, [mode]: value }));
  const [seenOpen, setSeenOpen] = useState(0);
  const opening = seenOpen !== openVersion;
  const [creating, setCreating] = useState(false);
  const [creatingParent, setCreatingParent] = useState<Task | null>(null);
  const [sources, setSources] = useState<string[]>([]);
  // 完整详情在任务区域内原地展开，看板保持挂载以保留筛选、滚动与分页。
  const [expanded, setExpanded] = useState(false);
  const openObject = useObjectOpener();
  const navigation = useRef(0);
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [notice, setNotice] = useState('');
  const [detailError, setDetailError] = useState('');
  const [detailAttempt, setDetailAttempt] = useState(0);
  const [progressLoading, setProgressLoading] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [attachmentBlocks, setAttachmentBlocks] = useState<ReadonlySet<string>>(() => new Set());
  const attachmentStatus = useCallback((taskId: string, blocked: boolean) => setAttachmentBlocks(current => {
    if (current.has(taskId) === blocked) return current;
    const next = new Set(current);
    if (blocked) next.add(taskId); else next.delete(taskId);
    return next;
  }), []);
  const [order, setOrder] = useState<string[]>(() => {
    try { const value: unknown = JSON.parse(localStorage.getItem('multivac.tasks.order.v1') ?? '[]'); return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(id)).slice(0, 10000) : []; } catch { return []; }
  });
  const [dragging, setDragging] = useState<Task | null>(null);
  const [target, setTarget] = useState<TaskColumn | null>(null);
  const boardRef = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!active || !selected) return;
    const main = boardRef.current?.parentElement;
    if (!main) return;
    const reveal = () => {
      const card = boardRef.current?.querySelector(`[data-task-id="${selected}"]`);
      if (!card) return;
      const bounds = main.getBoundingClientRect();
      const target = card.getBoundingClientRect();
      main.scrollLeft += target.left < bounds.left ? target.left - bounds.left : Math.max(0, target.right - bounds.right);
    };
    const observer = new ResizeObserver(reveal);
    observer.observe(main);
    const frame = requestAnimationFrame(reveal);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [active, openVersion, selected]);
  useEffect(() => { if (active) { store?.ensure(); void ensureLoaded().catch(() => undefined); } }, [active, store, ensureLoaded]);
  useEffect(() => {
    if (!active || !store) return;
    store.setFilter(opening ? {} : {
      ...(handling !== 'all' ? { humanOnly: handling === 'human' } : {}),
      ...(query.trim() ? { query: query.trim() } : {}),
      ...(project !== 'all' ? { projectId: project } : {}),
      ...(status !== 'all' ? { viewStatus: status as TaskViewStatus } : {}),
    });
  }, [active, store, query, project, status, handling, opening]);
  const rank = new Map(order.map((id, index) => [id, index]));
  const matching = tasks.filter((task) => (opening || handling === 'all' || !!task.humanOnly === (handling === 'human')) && matchesTask(task, opening ? '' : query, opening ? 'all' : project, opening ? 'all' : status, requests)).sort((a, b) => (rank.get(a.taskId) ?? Infinity) - (rank.get(b.taskId) ?? Infinity));
  const completed = splitCompleted(matching);
  const visible = !opening && !history && !query.trim() ? matching.filter((task) => !completed.older.includes(task)) : matching;
  const olderToggle = !query.trim() && completed.older.length > 0;
  useEffect(() => { if (!openVersion) return; setQuery(''); setProject('all'); setHandling('all'); if (mode === 'list') setListStatus('all'); setHistory(true); setSeenOpen(openVersion); }, [openVersion]);
  const visibleSelected = selected && visible.some((task) => task.taskId === selected) ? selected : null;
  useEffect(() => { if (selected && !visibleSelected) store?.select(null); }, [selected, visibleSelected, store]);
  const chosen = tasks.find((task) => task.taskId === visibleSelected);
  // 原型常驻六列；存在暂停任务或移动执行中任务时补充暂停列。
  const boardColumns = TASK_COLUMNS.filter((column) => column.id !== 'paused' || dragging?.status === 'running' || visible.some((task) => taskColumn(task, requests) === 'paused'));
  // 摘要只补充卡片上尚未表达的信息：待验收与待授权已由动作说明，执行中只看下一步，常规过程说明留在详情。
  const hasPending = (task: Task) => requests.some((request) => request.taskId === task.taskId && request.status === 'pending');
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
  useEffect(() => { onSelectionChange?.(selected); }, [selected, onSelectionChange]);
  useEffect(() => { if (!selected) setExpanded(false); }, [selected]);
  // 切换看板与列表表示要回到任务集合，收起完整详情。
  useEffect(() => { setExpanded(false); }, [mode]);
  // 侧栏与完整详情共用同一滚动容器；展开为完整详情时回到顶部，避免沿用侧栏滚动位置。
  useEffect(() => { if (expanded) inspectorRef.current?.scrollTo({ top: 0 }); }, [expanded]);
  useEffect(() => {
    let current = true;
    setDetail(null); setDetailError('');
    if (!visibleSelected || !store) return;
    void store.detail(visibleSelected).then((value) => { if (current) setDetail(value); }).catch((failure) => { if (current) setDetailError(failure instanceof Error ? failure.message : '详情未读取。'); });
    return () => { current = false; };
  }, [visibleSelected, chosen?.revision, store, detailAttempt]);
  if (!store) return null;
  const projectName = (task: Task) => workspaces?.find((workspace) => workspace.project?.projectId === task.projectId)?.name ?? (task.projectId ? '项目已失效' : '日常');
  async function act(task: Task, action: TaskControl['action']) {
    if (busy) return;
    if ((action === 'start' || action === 'resume') && attachmentBlocks.has(task.taskId)) {
      setNotice('附件变更尚未完成，请等待上传结束，或重试、取消失败的上传。');
      return;
    }
    if (action === 'cancel') {
      // 取消后任务进入终态不能恢复，按钮与拖到“已取消”列都先确认。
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
  async function earlierProgress() {
    const taskId = chosen?.taskId;
    const before = detail?.nextEventBefore;
    if (!store || !taskId || !before || progressLoading === taskId) return;
    setProgressLoading(taskId); setDetailError('');
    try {
      const page = await store.detail(taskId, before);
      setDetail((current) => current?.task.taskId === taskId && current.nextEventBefore === before
        ? { ...current, events: [...current.events, ...page.events], nextEventBefore: page.nextEventBefore } : current);
    } catch (failure) {
      if (store.snapshot().selected === taskId) setDetailError(failure instanceof Error ? failure.message : '进展未读取。');
    } finally { setProgressLoading((current) => current === taskId ? null : current); }
  }
  async function removeTask(task: Task) {
    const commandId = crypto.randomUUID();
    await confirm({
      title: `删除「${task.title}」`, tone: 'danger', icon: Trash2,
      description: '任务将从任务列表中移除，会话与成果保留。', confirmLabel: '删除任务',
      fallbackFocus: () => panelRef.current,
      action: async () => {
        await store!.remove(task, commandId);
        setOrder((current) => {
          const next = current.filter((id) => id !== task.taskId);
          try { localStorage.setItem('multivac.tasks.order.v1', JSON.stringify(next)); } catch { /* 当前窗口排序仍有效。 */ }
          return next;
        });
      },
    });
  }
  async function loadMore() {
    await store!.refresh(true);
    // 最后一页读完后按钮随之消失，焦点交还面板，避免落回页面开头。
    if (store!.snapshot().nextOffset === null) panelRef.current?.focus({ preventScroll: true });
  }
  function endDrag() { setDragging(null); setTarget(null); returnFocus.current?.focus(); }
  async function drop(column: TaskColumn, before?: string) {
    if (!dragging) return;
    const action = taskDropAction(dragging, requests, column);
    if (action.kind === 'reorder') {
      const next = reorderTasks(order, tasks.map((task) => task.taskId), dragging.taskId, before);
      setOrder(next); try { localStorage.setItem('multivac.tasks.order.v1', JSON.stringify(next)); } catch { /* 呈现排序仍在当前窗口有效。 */ }
    } else if (action.kind === 'request') store!.select(dragging.taskId);
    else if (action.kind === 'blocked') setNotice(action.label);
    else await act(dragging, action.kind);
    endDrag();
  }
  function dragOver(event: React.DragEvent, column: TaskColumn) {
    if (!dragging) return;
    event.preventDefault(); event.stopPropagation(); setTarget(column);
    const bounds = boardRef.current?.parentElement?.getBoundingClientRect();
    if (bounds && boardRef.current) {
      if (event.clientX < bounds.left + 48) boardRef.current.parentElement?.scrollBy({ left: -24 });
      if (event.clientX > bounds.right - 48) boardRef.current.parentElement?.scrollBy({ left: 24 });
    }
  }
  function selectTask(task: Task) {
    ++navigation.current;
    setSources([]);
    setNotice('');
    store!.select(task.taskId);
  }
  function openListTask(id: string) {
    // 当前查询内的行与看板同样直接选中，不先请求详情或重置筛选。
    // 展开出来的筛选外子任务仍走显式导航，保证它能进入可见集合。
    const task = visible.find((item) => item.taskId === id);
    if (task) selectTask(task);
    else void navigateTask(id);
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
  async function confirmHumanCompletion(task: Task) {
    if (busy) return;
    setBusy(task.taskId); setNotice('');
    try { await store!.confirmHumanCompletion(task); }
    catch (failure) { setNotice(failure instanceof Error ? failure.message : '完成确认失败，请刷新后重试。'); }
    finally { setBusy(null); }
  }
  const resumable = (task: Task) => !pendingHumanResume(task) && (task.status === 'paused' || (['waiting', 'recovery'].includes(task.status) && detail?.task.taskId === task.taskId && !!detail.runs?.[0]?.stopConfirmed));
  /** 卡片、列表与详情共用动作决策：看板窄卡片常规动作只留图标，列表统一为“图标 + 简短文案”保持列齐。 */
  const actions = (task: Task, variant: 'card' | 'list' | 'detail' = 'detail') => {
    const compact = variant !== 'detail';
    const pending = requests.find((request) => request.taskId === task.taskId && request.status === 'pending');
    const canResume = resumable(task);
    const button = (label: string, Icon: typeof Play, onClick: () => void, { attention = false, requiresInputs = false } = {}) => {
      const disabled = busy === task.taskId || requiresInputs && attachmentBlocks.has(task.taskId);
      const shortLabel = label.replace(/任务$/, '');
      if (variant === 'card' && !attention) {
        return <button type="button" className="icon-button task-card-primary" aria-label={`${label}：${task.title}`} title={label} disabled={disabled} onClick={onClick}><Icon /></button>;
      }
      if (variant === 'list' && !attention) {
        return <button type="button" className="inline-link task-card-primary task-list-action" aria-label={`${label}：${task.title}`} disabled={disabled} onClick={onClick}><Icon />{shortLabel}</button>;
      }
      return <button type="button" className={compact ? 'inline-link task-card-primary attention' : 'secondary-button compact'} aria-label={`${label}：${task.title}`} disabled={disabled} onClick={onClick}><Icon />{compact ? label : shortLabel}</button>;
    };
    const primary = task.executionTaskId && !['done', 'review', 'cancelled'].includes(task.status) ? button('查看父任务执行', ArrowRight, () => { void navigateTask(task.executionTaskId!); })
        // 人工请求集中在 Inbox 处理；授权经原任务会话处理，会话未就绪时先打开任务。
        : compact && pending ? button(PENDING_ACTIONS[pending.kind], pending.kind === 'review' ? CheckCircle2 : CircleAlert, () => pending.kind === 'authorization' ? task.sessionId ? onOpenSession(task.sessionId) : selectTask(task) : openObject ? void openObject({ kind: 'inbox', id: pending.requestId }) : selectTask(task), { attention: true })
        : !compact && pending ? (pending.kind === 'authorization' && task.sessionId ? button('处理授权', CircleAlert, () => onOpenSession(task.sessionId!)) : null)
        : task.humanOnly && !['done', 'cancelled'].includes(task.status) ? button('标记完成', CheckCircle2, () => void confirmHumanCompletion(task))
        : ['idle', 'failed'].includes(task.status) ? button('启动任务', Play, () => void act(task, 'start'), { requiresInputs: true })
        : canResume ? button('继续任务', Play, () => void act(task, 'resume'), { requiresInputs: true })
        // 阻塞原因已在摘要中展示，打开卡片即可查看详情，不再重复放置查看入口。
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
    <button type="button" className="task-cancel-action" title={['idle', 'paused', 'failed', 'done', 'cancelled'].includes(task.status) ? '删除任务' : '请先取消任务并等待执行停止'} aria-label={`删除任务：${task.title}`} disabled={busy === task.taskId || !['idle', 'paused', 'failed', 'done', 'cancelled'].includes(task.status)} onClick={() => void removeTask(task)}><Trash2 />删除任务</button>
  </>;
  const card = (task: Task) => <article key={task.taskId} className={`task-board-card ${selected === task.taskId ? 'selected' : ''} ${dragging?.taskId === task.taskId ? 'dragging' : ''} ${abnormalTask(task) ? 'abnormal' : ''} ${hasPending(task) ? 'attention' : ''}`} data-task-id={task.taskId} draggable onDragStart={(event) => { returnFocus.current = event.currentTarget; setDragging(task); setTarget(taskColumn(task, requests)); event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', task.taskId); }} onDragEnd={endDrag} onDragOver={(event) => dragOver(event, taskColumn(task, requests))} onDrop={(event) => { event.preventDefault(); event.stopPropagation(); void drop(taskColumn(task, requests), task.taskId); }} onKeyDown={(event) => {
    if (!dragging && event.key === ' ' && event.target === event.currentTarget) { event.preventDefault(); returnFocus.current = event.currentTarget; setDragging(task); setTarget(taskColumn(task, requests)); }
    else if (dragging && ['ArrowLeft', 'ArrowRight'].includes(event.key)) { event.preventDefault(); const index = boardColumns.findIndex((item) => item.id === target); const column = boardColumns[(index + (event.key === 'ArrowRight' ? 1 : -1) + boardColumns.length) % boardColumns.length]!; setTarget(column.id); boardRef.current?.querySelector(`[data-column="${column.id}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
    else if (dragging && event.key === 'Enter' && target) { event.preventDefault(); void drop(target); }
    else if (dragging && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); endDrag(); }
    else if (event.altKey && ['ArrowUp', 'ArrowDown'].includes(event.key)) { event.preventDefault(); const members = visible.filter((item) => taskColumn(item, requests) === taskColumn(task, requests)); const index = members.findIndex((item) => item.taskId === task.taskId); const before = event.key === 'ArrowUp' ? members[index - 1]?.taskId : members[index + 2]?.taskId; const next = reorderTasks(order, tasks.map((item) => item.taskId), task.taskId, before); setOrder(next); localStorage.setItem('multivac.tasks.order.v1', JSON.stringify(next)); }
  }} tabIndex={0} aria-label={`移动任务：${task.title}`}>
    <button type="button" className="task-card-open" aria-label={`查看任务：${task.title}`} aria-pressed={selected === task.taskId} onClick={() => selectTask(task)}>
      <strong title={task.title}>{task.title}</strong>{summary(task) && <p title={summary(task)}>{summary(task)}</p>}
    </button>
    {/* 属性与动作共用底部一行；空白处点击同样打开详情，键盘仍走标题按钮。 */}
    <div className="task-card-footer" onClick={(event) => { if (!(event.target as HTMLElement).closest('button')) selectTask(task); }}>
      <span className="task-card-meta">{task.parentTaskId && <span className="task-card-subtask" title="子任务"><CornerDownRight aria-hidden="true" /></span>}<TaskAssignee task={task} agents={agents} />{(opening || project === 'all') && <span className="task-card-project" title={projectName(task)}><Folder /><span>{projectName(task)}</span></span>}{/* 待处理请求已由左侧色条和文字动作表达，不再重复状态文字；异常任务保留状态文字，原因在详情中查看。 */}{!hasPending(task) && taskLabel(task, requests) !== columnLabel(taskColumn(task, requests)) && <span className={`task-status ${taskColumn(task, requests)} ${abnormalTask(task) ? 'danger' : ''}`}>{taskLabel(task, requests)}</span>}<TaskChildProgress progress={relations[task.taskId]?.children} /></span>
      {actions(task, 'card')}
    </div>
  </article>;
  return <div ref={panelRef} tabIndex={-1} className={`task-panel ${mode === 'board' ? 'board-mode' : ''} ${dragging ? 'is-dragging' : ''}`}>
    <ManagementPageActions>
      <div className="task-panel-toolbar">
        <label className="task-panel-search"><Search /><input aria-label="搜索任务" placeholder="搜索任务" maxLength={200} value={query} onChange={(event) => setQuery(event.target.value)} /></label>
        <div className="task-panel-filters" role="group" aria-label="任务筛选">
          <TaskFilter label="项目" name="任务项目筛选" icon={Folder} value={project} onChange={setProject} options={[{ id: 'all', label: '全部项目' }, ...(workspaces?.filter((workspace) => workspace.project).map((workspace, index) => ({ id: workspace.project!.projectId, label: workspace.name, divider: index === 0 })) ?? []), { id: 'daily', label: '日常' }]} />
          <TaskFilter label="处理方式" name="任务处理方式" icon={UserRound} value={handling} onChange={setHandling} options={[{ id: 'all', label: '全部任务' }, { id: 'human', label: '我来处理' }, { id: 'agent', label: 'Agent 处理' }]} />
          {mode === 'list' && <TaskFilter label="状态" name="任务状态筛选" icon={CircleDashed} value={listStatus} onChange={setListStatus} options={[{ id: 'all', label: '全部状态' }, { id: 'unfinished', label: '未完成' }, ...TASK_COLUMNS.map((column, index) => ({ ...column, icon: STATUS_ICONS[column.id], divider: index === 0, tone: STATUS_TONES[column.id] ?? '' }))]} />}
        </div>
        <div className="task-panel-tools">
          <div className="task-view-modes" role="group" aria-label="任务视图"><button type="button" aria-label="任务看板" aria-pressed={mode === 'board'} onClick={() => setMode('board')}><Columns3 />看板</button><button type="button" aria-label="任务列表" aria-pressed={mode === 'list'} onClick={() => { endDrag(); setMode('list'); }}><List />列表</button></div>
          <button type="button" className="primary" onClick={() => { setCreatingParent(null); setCreating(true); }}><Plus />新建任务</button>
        </div>
      </div>
    </ManagementPageActions>
    {(notice || error || requestError) && <div className="task-panel-error" role="alert">
      <span>{notice || error || requestError}</span>
      {error && <button type="button" className="inline-link" disabled={loading} onClick={() => void store.refresh(false, true)}>重试读取任务</button>}
      {requestError && <button type="button" className="inline-link" onClick={() => void requestStore?.refresh().catch(() => undefined)}>重试读取请求</button>}
    </div>}
    <div className={`task-panel-layout ${chosen ? 'inspecting' : ''}`}>
      <div className="task-panel-main">
        {mode === 'list' && loading && !tasks.length && <p className="task-empty loading-reveal" role="status">正在读取任务…</p>}
        {mode === 'board' ? <div ref={boardRef} className="task-panel-board" style={{ '--task-column-count': boardColumns.length } as CSSProperties} aria-label="任务状态看板" aria-busy={loading}>
          {boardColumns.map((column) => {
            const items = visible.filter((task) => taskColumn(task, requests) === column.id);
            const ColumnIcon = STATUS_ICONS[column.id];
            const dropAction = dragging ? taskDropAction(dragging, requests, column.id) : null;
            const dropClass = target === column.id ? dropAction?.kind === 'blocked' ? 'drop-blocked' : 'drop-target' : '';
            return <section className={`task-board-column ${column.id} ${dropClass}`} key={column.id} aria-label={column.label} data-column={column.id} onDragOver={(event) => dragOver(event, column.id)} onDrop={(event) => { event.preventDefault(); void drop(column.id); }}>
              <h2><ColumnIcon />{column.label}<span>{items.length}</span></h2>
              {dragging && target === column.id && <p className="task-drop-cue" role="status">{dropAction?.label}</p>}
              {items.map(card)}
              {!items.length && !(column.id === 'done' && olderToggle) && <p className="task-empty">{loading && !tasks.length ? <span className="loading-reveal">正在读取任务…</span> : '暂无任务'}</p>}
              {column.id === 'done' && olderToggle && <button type="button" className="task-column-more" aria-expanded={history} onClick={() => setHistory(!history)}>
                {history ? <><ChevronUp />收起更早完成的任务</> : <><ChevronDown />显示更早完成的 {completed.older.length} 个任务</>}
              </button>}
            </section>;
          })}
        </div> : <TaskTreeList visible={visible} selected={selected} projectName={projectName} summary={summary} actions={(task) => actions(task, 'list')} onOpen={openListTask} status={(task) => <span className={`task-status ${taskColumn(task, requests)} ${abnormalTask(task) ? 'danger' : ''}`}>{taskLabel(task, requests)}</span>} />}

        {!loading && !visible.length && <p className="task-empty"><Search />没有符合筛选条件的任务</p>}
        {/* 列表末尾：只展示可操作入口（更早完成 / 加载更多），任务总数仅保留给辅助技术，不在视觉上额外报数。 */}
        {mode === 'list' && <footer className="task-list-footer">
          {(olderToggle || nextOffset !== null) && <div className="task-list-footer-actions">
            {olderToggle && <button type="button" className="task-list-older" aria-expanded={history} onClick={() => setHistory(!history)}>
              {history ? <><ChevronUp aria-hidden="true" />收起更早完成的任务</> : <><ChevronDown aria-hidden="true" />显示更早完成的 {completed.older.length} 个任务</>}
            </button>}
            {nextOffset !== null && <button type="button" className="secondary-button compact" disabled={loading} onClick={() => void loadMore()}>{loading && <LoaderCircle className="spin" aria-hidden="true" />}加载更多任务</button>}
          </div>}
          <p className="sr-only"><span aria-label="任务数量">当前显示 {visible.length} / {total} 个任务</span>{nextOffset !== null && total > nextOffset && <span>，还有 {total - nextOffset} 个未加载</span>}</p>
        </footer>}
        {/* 看板列高不一：加载入口吸附在滚动区底部，长列中途也能继续加载，不必先滚到最高一列的末尾。 */}
        {mode === 'board' && nextOffset !== null && <div className="task-load-more">
          <div role="group" aria-label="更多任务">
            <span aria-live="polite">{loading ? '正在加载更多任务…' : total > nextOffset ? `还有 ${total - nextOffset} 个任务未加载` : '还有更多任务未加载'}</span>
            <button type="button" disabled={loading} onClick={() => void loadMore()}>{loading ? <LoaderCircle className="spin" aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}加载更多任务</button>
          </div>
        </div>}
      </div>
      {/* 完整详情覆盖任务区域，Esc 或“返回任务”一步关闭详情回到看板或列表；看板在下方保持挂载。 */}
      {chosen && <aside ref={inspectorRef} tabIndex={-1} className={`task-inspector ${expanded ? 'task-detail-page' : ''}`} aria-label="任务详情"
        onKeyDown={expanded ? (event) => { if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); ++navigation.current; setSources([]); setExpanded(false); store.select(null); } } : undefined}>
        <TaskInspectorContent key={chosen.taskId} layout={expanded ? 'page' : 'peek'} task={chosen} detail={detail?.task.taskId === chosen.taskId ? detail : null} requests={requests} project={projectName(chosen)} agent={agentName(agents, chosen.agentId)}
          back={sources.length > 0 && <button type="button" className="task-relation-back" onClick={() => void navigateTask(sources[sources.length - 1]!, true)}><ArrowLeft aria-hidden="true" />返回「{taskById.get(sources[sources.length - 1]!)?.title ?? '来源任务'}」</button>}
          navigation={<TaskIconButton label="关闭任务详情" onClick={() => { ++navigation.current; setSources([]); setExpanded(false); store.select(null); }}><X /></TaskIconButton>}
          actions={actions(chosen)} hint={resumeHint(chosen)} management={management(chosen)}
          parent={chosen.parentTaskId && <button type="button" className="task-page-parent" onClick={() => void navigateTask(chosen.parentTaskId!)}>{taskById.get(chosen.parentTaskId)?.title ?? relations[chosen.taskId]?.parent?.title ?? '查看父任务'}</button>}
          onExpand={() => setExpanded(true)}
          onClose={() => { ++navigation.current; setSources([]); setExpanded(false); store.select(null); }}
          relationOverview={<TaskRelationOverview task={chosen} onOpen={(id) => void navigateTask(id)} onExpand={() => setExpanded(true)} />}
          relations={<TaskRelations key={chosen.taskId} task={chosen} onOpen={(id) => void navigateTask(id)} onCreateChild={() => { setCreatingParent(chosen); setCreating(true); }} />}
          error={detailError} retry={() => setDetailAttempt((attempt) => attempt + 1)} earlier={() => void earlierProgress()} loadingEarlier={progressLoading === chosen.taskId}
          onAttachmentsBlocked={attachmentStatus} humanOnlyBusy={busy === chosen.taskId} onHumanOnly={(humanOnly) => void updateHumanOnly(chosen, humanOnly)} onOpenSession={onOpenSession} onPriority={(priority) => void store.update(chosen, { priority }).catch((failure) => setNotice(failure.message))} />
      </aside>}
    </div>
    {creating && <NewTaskDialog {...(creatingParent ? { parentTask: creatingParent } : {})} initialProjectId={project} projects={workspaces?.filter((workspace) => workspace.project).map((workspace) => ({ id: workspace.project!.projectId, name: workspace.name })) ?? []} onClose={() => { setCreating(false); setCreatingParent(null); }} onCreated={(task) => { setCreating(false); setCreatingParent(null); void navigateTask(task.taskId); }} />}
  </div>;
}
