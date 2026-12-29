import { SubagentGroupCard, useSubagents } from '../subagents/subagent-activity.js';
import { SubagentSessionView } from '../subagents/subagent-session-view.js';
import { TaskAttachments } from './task-attachments.js';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowRight, Bot, ChevronDown, ChevronLeft, CircleAlert, FileText, Folder, Maximize2, MoreHorizontal, UserRound } from 'lucide-react';
import type { Task, TaskDetail, HumanRequest, SubagentListItem, TaskRelationSummary } from '@multivac/contracts';
import { ArtifactPreview } from './artifact-preview.js';
import { STATUS_ICONS, taskColumn, taskStatusView } from './task-panel-state.js';
import { TaskFilter } from './task-filter.js';
import { TaskIconButton } from './task-icon-button.js';
import { TaskProperty } from './task-property.js';
import { Disclosure } from '../../components/disclosure.js';
import { ExpandableContent } from '../../components/expandable-content.js';
import { MarkdownBody } from '../assistant/markdown-body.js';
import { formatEventTime, presentTaskEvents, type PresentedTaskEvent } from './task-event-presentation.js';
import { placeSubagentsInActivity, type TaskActivityTimeline } from './task-activity-timeline.js';
import { useObjectOpener } from '../assistant/object-links.js';

/** 待处理请求在任务里只做记录，处理统一引导到 Inbox；授权仍经原任务会话处理。 */
const REQUEST_NOTICES: Record<Exclude<HumanRequest['kind'], 'authorization'>, string> = { review: '成果待验收', clarification: '需要你回应', recovery: '恢复待确认' };

/** 委派节点的圆点：仍在处理为强调色，有未正常结束的为危险色。 */
function subagentTone(items: readonly SubagentListItem[]): string {
  if (items.some(item => !item.stopConfirmed)) return 'running';
  return items.some(item => ['failed', 'exhausted', 'interrupted', 'reconcile'].includes(item.status)) ? 'danger' : '';
}

/**
 * 任务详情分两层：peek 为列表旁的侧栏速览，只回答“现在怎样、要我做什么”；
 * page 为原地展开的完整详情，左栏为目标、成果与进展，右栏为属性、关系、附件与执行环境。
 */
export function TaskInspectorContent({ task, relation, detail, requests, project, agent, layout, parent, back, actions, hint, management, relations, relationOverview, error, retry, earlier, loadingEarlier, onExpand, onCollapse, onPriority, onOpenSession, onHumanOnly, humanOnlyBusy, onToolAutoReview, onAttachmentsBlocked }: {
  task: Task; relation: TaskRelationSummary | undefined; detail: TaskDetail | null; requests: readonly HumanRequest[]; project: string;
  /** 执行智能体的显示名。 */
  agent: string;
  layout: 'peek' | 'page';
  /** 完整详情顶栏中的父任务入口。 */
  parent: ReactNode;
  /** 返回上一层入口，从详情内的链接打开时显示在标题上方。 */
  back: ReactNode;
  /** 主要动作与进入现场，以及跟随当前情况展示的补充说明。 */
  actions: ReactNode; hint: ReactNode;
  management: ReactNode;
  /** 完整详情中的关系区块与侧栏中的关系汇总。 */
  relations: ReactNode; relationOverview: ReactNode;
  error: string; retry: () => void; earlier: () => void; loadingEarlier: boolean;
  /** 展开完整详情（记录触发按钮以便归还焦点）；从完整详情退回侧栏详情。 */
  onExpand: (trigger: HTMLElement) => void; onCollapse: () => void;
  humanOnlyBusy: boolean;
  onAttachmentsBlocked: (taskId: string, blocked: boolean) => void;
  onHumanOnly: (value: boolean) => void;
  /** 修改任务的工具自动审核开关；保存中复用 humanOnlyBusy 防止重复提交。 */
  onToolAutoReview: (enabled: boolean) => void;
  onPriority: (priority: Task['priority']) => void; onOpenSession: (id: string) => void;
}) {
  const page = layout === 'page';
  const openObject = useObjectOpener();
  const attachmentStatus = useCallback((blocked: boolean) => onAttachmentsBlocked(task.taskId, blocked), [onAttachmentsBlocked, task.taskId]);
  const [openEvents, setOpenEvents] = useState<ReadonlySet<number>>(() => new Set());
  // 子智能体委派只在完整详情中排入进展；传入全部委派，由时间线按已读取的进展范围取舍。
  const subagents = useSubagents({ taskId: task.taskId, active: page, limit: 100, history: true });
  const subagentItems = subagents.page?.items ?? [];
  // 记录所属任务，切换任务后不再展示上一任务的委派过程。
  const [openedSubagent, setOpenedSubagent] = useState<{ taskId: string; item: SubagentListItem } | null>(null);
  const [output, setOutput] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const eventsEnd = useRef<HTMLLIElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const pending = requests.filter((request) => request.taskId === task.taskId && request.status === 'pending');
  // 未开始的原因只是占位说明，审核中与已完成由状态和下方请求表达，其余状态的原因才值得单独一行。
  const note = ['idle', 'review', 'done'].includes(task.status) ? '' : task.reason;
  // 有子任务但尚未以任务树执行时，提示启动后的执行方式。
  // 只在完整详情中说明，速览不常驻这类低频信息。
  const treePending = page && !!detail?.totalChildren && !detail.runs?.[0]?.treeTasks;
  const rawEvents = detail?.events ?? [];
  const events = presentTaskEvents(rawEvents, page ? 'individual' : 'collapse');
  // 侧栏看最近十条，随侧栏整体滚动；完整详情展示全部已读取记录，列表过长时在区域内滚动。
  const peekLimit = 10;
  const timeline: TaskActivityTimeline = page
    ? placeSubagentsInActivity(events, subagentItems, detail?.nextEventBefore ? rawEvents.at(-1)?.occurredAt ?? '' : null)
    : { entries: events.slice(0, peekLimit).map(event => ({ kind: 'event', event })), untimed: [] };
  const opened = page && openedSubagent?.taskId === task.taskId ? openedSubagent.item : null;
  const openSubagent = (item: SubagentListItem) => setOpenedSubagent({ taskId: task.taskId, item });
  const StatusIcon = ['failed', 'recovery'].includes(task.status) ? CircleAlert : STATUS_ICONS[taskColumn(task, requests)];
  const { label: statusLabel, tone } = taskStatusView(task, requests, relation);
  // 待验收版本已由 Inbox 请求呈现，这里只列其他成果。
  const reviewIds = new Set(pending.filter((request) => request.kind === 'review').map((request) => request.artifactVersionId));
  const artifacts = [...(detail?.artifacts ?? [])].filter((version) => !reviewIds.has(version.versionId)).sort((a, b) => b.version - a.version);
  // 成果行在原地展开预览，用与其他展开区一致的下拉箭头，不用暗示跳转的右箭头。
  const artifact = (version: NonNullable<TaskDetail['artifacts']>[number]) => <button type="button" className="task-output-link" key={version.versionId} aria-expanded={output === version.versionId} onClick={() => setOutput(output === version.versionId ? null : version.versionId)}><FileText /><span><strong>{version.title}</strong><small>版本 {version.version} · {version.status === 'accepted' ? '已验收' : version.status === 'changes' ? '待修改' : '待核对'}</small></span><ChevronDown className="disclosure-chevron" /></button>;
  // 完整详情默认展示全部进展：列表末尾进入可见区域时自动读取更早一页，读完或失败后不再触发。
  const nextEventBefore = page ? detail?.nextEventBefore ?? null : null;
  const readEarlier = useRef(earlier);
  readEarlier.current = earlier;
  useEffect(() => {
    const end = eventsEnd.current;
    // 读取出错时停止自动读取，由错误提示中的重试恢复，避免失败后反复请求。
    if (!end || !nextEventBefore || loadingEarlier || error) return;
    const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) readEarlier.current(); }, { root: end.closest('.task-events'), rootMargin: '120px' });
    observer.observe(end);
    return () => observer.disconnect();
  }, [nextEventBefore, loadingEarlier, error, timeline.entries.length]);
  useEffect(() => {
    if (!menuOpen) return;
    menu.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    const close = (event: PointerEvent) => { if (!menu.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) setMenuOpen(false); };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [menuOpen]);

  const state = <div className={`task-state-control ${tone}`}><span className={`task-status ${tone}`}><StatusIcon aria-hidden="true" />{statusLabel}</span></div>;
  const projectLabel = <span className="task-inspector-project" title={project}><Folder aria-hidden="true" /><span>{project}</span></span>;
  const iconControls = <>
    {!page && <TaskIconButton label="展开完整详情" data-opens="page:toolbar" onClick={(event) => onExpand(event.currentTarget)}><Maximize2 /></TaskIconButton>}
    <button ref={trigger} type="button" className="icon-button" aria-label="更多任务操作" aria-expanded={menuOpen} onClick={() => setMenuOpen(!menuOpen)}><MoreHorizontal /></button>
    {menuOpen && <div
      ref={menu} className="task-management-popover" role="group" aria-label="更多任务操作"
      onMouseDown={(event) => {
        // Safari 点击按钮时可能先把焦点移出菜单；保留当前焦点，避免失焦关闭吞掉点击。
        if (event.button === 0) event.preventDefault();
      }}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node) && event.relatedTarget !== trigger.current) setMenuOpen(false); }}
      onKeyDown={(event) => {
        event.stopPropagation();
        // 菜单紧跟触发按钮：从首项向前离开时焦点回到触发按钮，失焦判断不会收起菜单，与 Esc 一并处理。
        const leavingBackward = event.key === 'Tab' && event.shiftKey && event.target === event.currentTarget.querySelector('button:not(:disabled)');
        if (event.key === 'Escape' || leavingBackward) { event.preventDefault(); setMenuOpen(false); trigger.current?.focus(); }
      }}
      onClick={(event) => { if ((event.target as HTMLElement).closest('button:not(:disabled)')) { trigger.current?.focus(); setMenuOpen(false); } }}
    >{management}</div>}
  </>;
  const controls = <>{actions}{iconControls}</>;

  // 待处理请求（授权除外）在任务中只记录并引导到 Inbox；有请求时它就是当前情况，不再重复通用的等待原因。
  const notices = pending.filter((request) => request.kind !== 'authorization');
  const current = <>
    {(notices.length > 0 || note || hint || task.executionTaskId || treePending) && <section className={`task-current-note ${notices.length ? 'waiting' : tone}`} aria-label="当前情况说明">
      {notices.map((request) => <button key={request.requestId} type="button" className="task-request-notice" disabled={!openObject} onClick={() => void openObject?.({ kind: 'inbox', id: request.requestId })}>
        <CircleAlert aria-hidden="true" />
        <strong>{REQUEST_NOTICES[request.kind as keyof typeof REQUEST_NOTICES]}</strong>
        <span className="task-request-notice-go">在 Inbox 中处理<ArrowRight aria-hidden="true" /></span>
        {request.kind === 'clarification' && <small>{request.question}</small>}
      </button>)}
      {!notices.length && note && <p>{note}</p>}
      {task.executionTaskId && <p className="task-muted">由父任务会话统一处理，没有独立子任务运行；暂停、继续请在父任务操作。</p>}
      {treePending && <p className="task-muted">启动后，由当前任务的一个会话完成全部子任务并进行整体核验。</p>}
      {hint}
    </section>}
    {!!detail?.runs?.[0]?.treeTasks?.length && <section className="task-current-note" aria-label="任务树执行"><p>同一会话执行子任务：本次固定范围 {detail.runs[0].treeTasks.length} 项；本轮成果候选 {detail.runs[0].childResults?.length ?? 0} 项。</p><p className="task-muted">候选在父运行停止后核对，登记不等于完成；整体成果最后核验。</p></section>}
    {error && <div className="task-panel-error" role="alert"><span>{error}</span><button type="button" className="inline-link" onClick={retry}>重试任务详情</button></div>}
  </>;

  const goalBody = <MarkdownBody identity={`task-goal:${task.taskId}`} text={task.goal} />;
  // 目标与标题相同时不重复展示。
  const goal = task.goal.trim() !== task.title.trim() && <section className="task-goal-section" aria-label="目标">
    <h3>目标</h3>
    {/* 速览中长目标限高渐隐，默认展示约 8 行（10 行以内完整展示），减少常规目标的折叠；完整详情展示全文。 */}
    {page ? goalBody : <ExpandableContent maxHeight={180} expandLabel="展开目标" collapseLabel="收起目标">{goalBody}</ExpandableContent>}
  </section>;

  const handler = <TaskFilter label="处理方" name="任务处理方" icon={task.humanOnly ? UserRound : Bot} appearance="field" floating disabled={humanOnlyBusy || !['idle', 'paused', 'failed'].includes(task.status) || !detail || !!detail.runs?.length || pending.length > 0} value={task.humanOnly ? 'human' : 'agent'} onChange={(id) => onHumanOnly(id === 'human')} options={[{ id: 'agent', label: agent, icon: Bot }, { id: 'human', label: '我来处理', icon: UserRound }]} />;
  const priority = <TaskFilter label="优先级" name="任务优先级" icon={CircleAlert} appearance="field" floating disabled={['done', 'cancelled'].includes(task.status)} value={task.priority} onChange={(id) => onPriority(id as Task['priority'])} options={[{ id: 'high', label: '高' }, { id: 'medium', label: '中' }, { id: 'low', label: '低' }]} />;
  // 工具自动审核：人工任务不执行工具，不显示；由父任务统一执行时以父任务设置为准，这里只读。
  const reviewEnabled = task.toolAutoReviewEnabled === true;
  const reviewLocked = !!task.executionTaskId || ['done', 'cancelled'].includes(task.status);
  const toolReview = !task.humanOnly && <span className="task-prop-switch">
    <button type="button" role="switch" className="preference-switch" aria-label="工具自动审核" aria-checked={reviewEnabled}
      disabled={humanOnlyBusy || reviewLocked} onClick={() => onToolAutoReview(!reviewEnabled)}><span /></button>
    <small>{task.executionTaskId ? '由父任务会话控制' : reviewEnabled ? '审核模型可批准单次' : '授权申请由你审核'}</small>
  </span>;
  const acceptance = task.humanOnly ? '由你确认完成' : task.acceptanceMode === 'top-level' ? '随顶层任务验收' : task.acceptance ? '需要人工验收' : task.acceptanceCriteria || '待明确自检要求';

  // 工作会话提交的完成说明是交付记录，验收本身在 Inbox 中进行。
  const reportBody = task.completionReport && <MarkdownBody identity={`completion-report:${task.completionReport.reportId}`} text={task.completionReport.summary} />;
  const report = task.completionReport && <section className="task-report-section" aria-label="工作会话完成说明"><h3>完成说明</h3>{page ? reportBody : <ExpandableContent maxHeight={180}>{reportBody}</ExpandableContent>}{task.status === 'paused' && task.feedback && <p className="task-goal">修改意见：{task.feedback}</p>}<button type="button" className="inline-link" onClick={() => onOpenSession(task.completionReport!.sessionId)}>查看来源会话</button></section>;
  const outputs = artifacts.length > 0 && <section aria-label="成果"><h3>{reviewIds.size ? '其他成果' : '成果'}</h3>{artifact(artifacts[0]!)}{artifacts.length > 1 && <Disclosure summary="历史成果" meta={artifacts.length - 1}>{artifacts.slice(1).map(artifact)}</Disclosure>}{output && !reviewIds.has(output) && <ArtifactPreview versionId={output} embedded />}</section>;

  const hasMoreEvents = events.length > peekLimit || !!detail?.nextEventBefore;
  // 委派读取完成（或失败）前不下“暂无进展”的结论。
  const subagentsSettled = !page || !!subagents.page || !!subagents.error;
  const eventRow = (item: PresentedTaskEvent) => {
    const long = item.text.length > 80;
    const open = openEvents.has(item.id);
    return <li key={item.id} className={item.tone}>
      <div className="task-event-body">
        <p className={long && !open ? 'collapsed' : undefined}>{item.text}{item.count > 1 && <small className="task-event-count">×{item.count}</small>}</p>
        {long && <button type="button" className="inline-link" aria-expanded={open} onClick={() => setOpenEvents((previous) => { const next = new Set(previous); if (!next.delete(item.id)) next.add(item.id); return next; })}>{open ? '收起' : '展开'}</button>}
      </div>
      <time dateTime={item.occurredAt}>{formatEventTime(item.occurredAt)}</time>
    </li>;
  };
  const activity = detail && <section className="task-activity">
    <div className="task-section-header">
      <h3>最近进展</h3>
      {!page && hasMoreEvents && <button type="button" className="inline-link task-section-action" data-opens="page:events" onClick={(event) => onExpand(event.currentTarget)}>全部<ArrowRight aria-hidden="true" /></button>}
    </div>
    {!timeline.entries.length && !timeline.untimed.length && !detail.nextEventBefore && subagentsSettled && <p className="task-muted">暂无进展</p>}
    {/* 时间线：正文在左、时间在右；长说明默认两行，可逐条展开。子智能体委派按创建时间插在对应位置。 */}
    {(!!timeline.entries.length || !!nextEventBefore) && <ol className={`task-events ${page ? 'scrollable' : ''}`}>{timeline.entries.map((entry) => entry.kind === 'event' ? eventRow(entry.event)
      : <li key={`subagents:${entry.group.key}`} className={`task-event-subagents ${subagentTone(entry.group.items)}`}>
        <div className="task-event-body"><SubagentGroupCard items={entry.group.items} onOpen={openSubagent} /></div>
        <time dateTime={entry.at}>{formatEventTime(entry.at)}</time>
      </li>)}{nextEventBefore && <li ref={eventsEnd} className="task-events-more" role="status">{loadingEarlier ? '正在读取更早进展…' : '继续滚动读取更早进展'}</li>}</ol>}
    {/* 没有可用创建时间的委派无法判断先后，单独列出而不推测位置。 */}
    {timeline.untimed.length > 0 && <section className="task-subagents-untimed" aria-label="未记录时间的委派">
      <p className="task-muted">以下委派没有记录创建时间，未排入进展。</p>
      {timeline.untimed.map(group => <SubagentGroupCard key={group.key} items={group.items} onOpen={openSubagent} />)}
    </section>}
    {page && subagents.error && <p className="task-panel-error" role="alert"><span>委派读取失败：{subagents.error}</span><button type="button" className="inline-link" onClick={() => void subagents.refresh()}>重试</button></p>}
    {opened && <SubagentSessionView item={subagentItems.find(item => item.id === opened.id) ?? opened} items={subagentItems} onClose={() => setOpenedSubagent(null)} />}
  </section>;

  const editableAttachments = !!detail && ['idle', 'paused', 'failed'].includes(task.status) && !task.executionTaskId && !detail.runs?.some(run => !run.stopConfirmed);
  // 执行环境只放运行时的环境事实（方式、目录、输入快照）；运行状态由当前情况与最近进展表达，不在这里重复。
  const run = detail?.runs?.[0];
  const inputRuns = detail?.inputHistory ?? [];
  const executionInfo = <section className="task-execution-info"><Disclosure variant="section" summary="执行环境" open>
    <dl className="task-exec-list">
      {/* 现行执行方式无需用户关注；只有旧原生隔离方式影响恢复，才单独说明。 */}
      {run && run.executionMode !== 'workspace' && <div><dt>执行方式</dt><dd>旧原生隔离方式：保留原记录，恢复前需先核对停止。</dd></div>}
      <div><dt>执行目录</dt><dd>{task.humanOnly ? '无需 Agent 执行目录' : run?.directory?.path ? <code className="task-exec-path">{run.directory.path}</code> : detail ? '尚未准备' : <span className="loading-reveal">读取中…</span>}</dd></div>
      {/* 每轮启动时固定下来的附件版本：只列出带附件的轮次（保留原轮次编号），都没有附件时整块不显示；最近一轮默认展开。 */}
      {inputRuns.some((item) => item.inputSnapshot!.attachments.length) && <div><dt>每轮启动时的附件</dt><dd><section className="task-input-history" aria-label="每轮启动时的附件">{inputRuns.map((item, index) => ({ item, round: inputRuns.length - index })).filter(({ item }) => item.inputSnapshot!.attachments.length).map(({ item, round }, index) => {
        const files = item.inputSnapshot!.attachments;
        return <Disclosure key={item.runId} open={index === 0 || undefined} summary={`第 ${round} 轮 · ${formatEventTime(item.createdAt)}`} meta={`${files.length} 个附件`}>
          <ul className="task-exec-files">{files.map(file => <li key={file.id} title={`SHA-256：${file.sha256}`}><span>{file.name}</span>{file.taskId !== task.taskId && <small>来自其他任务</small>}<a className="inline-link" href={`/api/tasks/${task.taskId}/input-snapshots/${item.runId}/attachments/${file.id}/content`} download={file.name}>下载固定原件</a></li>)}</ul>
        </Disclosure>;
      })}</section></dd></div>}
    </dl>
  </Disclosure></section>;

  if (page) return <>
    {/* 完整详情顶栏：左侧返回任务并标明项目与父任务位置，右侧只保留任务操作。 */}
    <header className="task-page-bar">
      <div className="task-page-crumbs">
        <button type="button" className="task-page-back" onClick={onCollapse}><ChevronLeft aria-hidden="true" />返回任务</button>
        {projectLabel}
        {parent}
      </div>
      <div className="task-inspector-controls">{state}{controls}</div>
    </header>
    <div className="task-page-body">
      {back}
      <h2 className="task-page-title">{task.title}</h2>
      <div className="task-page-grid">
        <div className="task-page-main">
          {current}
          {goal}
          {/* 子任务等关系是任务内容的一部分，放在主栏目标之后。 */}
          {relations}
          {report}
          {outputs}
          {!detail && !error && <p className="task-muted loading-reveal" role="status">正在读取任务详情…</p>}
          {activity}
        </div>
        <aside className="task-page-side" aria-label="任务信息">
          {/* 范围属于执行约束，只在完整详情中作为属性展示。 */}
          <section className="task-props" aria-label="任务属性">
            <h3>属性</h3>
            <dl className="task-prop-list">
              <TaskProperty label="处理方">{handler}</TaskProperty>
              <TaskProperty label="优先级"><span className="task-prop-priority" data-priority={task.priority}>{priority}</span></TaskProperty>
              <TaskProperty label="范围">{task.scope || (task.humanOnly ? '未指定' : '本任务独立目录')}</TaskProperty>
              <TaskProperty label="验收">{acceptance}</TaskProperty>
              {toolReview && <TaskProperty label="自动审核">{toolReview}</TaskProperty>}
            </dl>
          </section>
          <TaskAttachments taskId={task.taskId} layout="inline" onBlocked={attachmentStatus} editable={editableAttachments} />
          {executionInfo}
        </aside>
      </div>
    </div>
  </>;

  return <>
    {/* 头部吸顶：顶栏只保留项目名与图标操作避免窄栏挤压，状态胶囊、主要动作与进入现场放在标题下方。 */}
    <header className="task-inspector-heading">
      {back}
      <div className="task-inspector-toolbar">
        <div className="task-inspector-meta-bar">{projectLabel}</div>
        <div className="task-inspector-controls">{iconControls}</div>
      </div>
      <h2 className="task-inspector-title">{task.title}</h2>
      <div className="task-inspector-status-bar">
        {state}
        {actions}
      </div>
    </header>
    {current}
    {goal}
    {report}
    {outputs}
    {!detail && !error && <p className="task-muted loading-reveal" role="status">正在读取任务详情…</p>}
    <section className="task-props" aria-label="任务属性">
      <dl className="task-prop-grid">
        <div className="task-prop-cell"><dt>处理方</dt><dd>{handler}</dd></div>
        <div className="task-prop-cell" data-priority={task.priority}><dt>优先级</dt><dd>{priority}</dd></div>
        <div className="task-prop-cell"><dt>验收</dt><dd className="task-prop-text" title={acceptance}>{acceptance}</dd></div>
      </dl>
    </section>
    {relationOverview}
    {/* 侧栏只展示附件，添加与移除在完整详情中进行。 */}
    <TaskAttachments taskId={task.taskId} layout="inline" hideEmpty onBlocked={attachmentStatus} editable={false} />
    {activity}
  </>;
}
