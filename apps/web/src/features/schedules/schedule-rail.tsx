import { useEffect, useState, type ReactNode } from 'react';
import { type ControlSchedule, type ScheduleDetail, type ScheduleOccurrence, type Schedule } from '@multivac/contracts';
import { Bell, Bot, CalendarClock, ChevronLeft, ChevronRight, CircleAlert, Globe, Inbox, LoaderCircle, MessageSquare, Pause, Pencil, Play, Plus, RefreshCw, Square, Trash2, X, Zap } from 'lucide-react';
import { InfoTip } from '../../components/info-tip.js';
import { Tooltip } from '../../components/tooltip.js';
import { agentName, useAgents } from '../agents/use-agents.js';
import { useTaskRequests } from '../tasks/task-requests-provider.js';
import { TaskIconButton } from '../tasks/task-icon-button.js';
import { useDeletedProjects, useNamedWorkspaces, useWorkspaces } from '../workspace/workspace-sessions-provider.js';
import { ScheduleEditor } from './schedule-editor.js';
import { ACTION_LABELS, MISSED_POLICIES, OCCURRENCE_STATES, SCHEDULE_STATES, bytesLabel, describeRule, durationLabel, formatAt, occurrenceLabel, timeZoneLabel, type Tone } from './schedule-format.js';
import { SCHEDULE_HISTORY_SIZE as HISTORY_SIZE, byNextTrigger, type ScheduleListItem as ListItem, type SchedulesModel } from './use-schedules.js';
import './schedules.css';

/** 已结束与已删除只为查看历史保留，默认折叠在列表末尾。 */
const HISTORY_GROUPS = [
  { id: 'completed', label: '已结束' },
  { id: 'deleted', label: '已删除' },
] as const;

/**
 * 任务页侧栏下半部分：启用中与已暂停合并按下次触发升序排列，没有下次触发的放最后；
 * 点击行在侧栏原位打开详情，开关直接启停。
 */
export function ScheduleRailList({ model, searching, onOpen, onCreate }: {
  model: SchedulesModel; searching: boolean;
  onOpen: (id: string, trigger: HTMLElement) => void; onCreate: () => void;
}) {
  const { groups, error, pending, busy, unsavedCommand, locked } = model;
  const [open, setOpen] = useState({ completed: false, deleted: false });
  const live = groups ? [...groups.active.items, ...groups.paused.items].sort(byNextTrigger) : [];
  const liveTotal = groups ? groups.active.total + groups.paused.total : 0;
  const empty = groups && liveTotal + groups.completed.total + groups.deleted.total === 0;
  const row = (item: ListItem) => <ScheduleRow key={item.scheduleId} item={item} locked={locked}
    onSelect={(trigger) => onOpen(item.scheduleId, trigger)} onToggle={() => void model.control(item, item.state === 'active' ? 'pause' : 'enable')} />;

  return <section className="task-rail-section schedule-rail" aria-labelledby="task-rail-schedules" data-rail-section="schedules" tabIndex={-1}>
    <header className="task-rail-heading">
      <h2 id="task-rail-schedules"><CalendarClock aria-hidden="true" />定时安排{groups && <span className="task-rail-count">{liveTotal}</span>}</h2>
      <TaskIconButton label="刷新安排" onClick={model.retry}><RefreshCw /></TaskIconButton>
      <TaskIconButton label="新建定时安排" disabled={!model.context || locked} onClick={onCreate}><Plus /></TaskIconButton>
    </header>

    {(error || pending) && <div className="schedule-notice" role={error ? 'alert' : 'status'}>
      <CircleAlert aria-hidden="true" />
      <span>{[error, pending && '上次操作尚未确认结果。'].filter(Boolean).join(' ')}</span>
      {pending && <button type="button" className="inline-link" disabled={busy} onClick={() => void model.reconcile()}>核对上次操作</button>}
      {pending && unsavedCommand && <button type="button" className="inline-link" disabled={busy} onClick={model.retryPending}>重试原命令</button>}
    </div>}

    <div className="schedule-list" role="region" aria-label="安排列表">
      {!groups && (error ? <p className="schedule-empty">安排尚未读取，请点击“刷新安排”重试。</p> : <p className="schedule-empty loading-reveal" role="status">正在读取安排…</p>)}
      {empty && <div className="schedule-empty"><strong>{searching ? '没有符合搜索的安排' : '还没有定时安排'}</strong><p>可以点“新建定时”，也可以直接对 Multivac 说“每个工作日早上 9 点检查依赖安全公告”。</p></div>}
      {groups && !empty && <>
        {live.map(row)}
        {!live.length && <p className="task-rail-muted">没有启用或暂停中的安排。</p>}
        {(groups.active.total > groups.active.items.length || groups.paused.total > groups.paused.items.length) && <p className="schedule-group-more">仅显示前 {live.length} 项，可用搜索缩小范围。</p>}
        {HISTORY_GROUPS.filter((group) => groups[group.id].total > 0).map((group) => {
          const list = groups[group.id];
          return <section key={group.id} className={`schedule-group ${group.id}`} aria-label={group.label}>
            <button type="button" className="schedule-group-header" aria-expanded={open[group.id]} onClick={() => setOpen((current) => ({ ...current, [group.id]: !current[group.id] }))}>
              <span>{group.label}</span><span className="schedule-group-count">{list.total}</span>
              <ChevronRight className="schedule-group-chevron" aria-hidden="true" />
            </button>
            {open[group.id] && <div className="schedule-group-items">
              {list.items.map(row)}
              {list.total > list.items.length && <p className="schedule-group-more">仅显示前 {list.items.length} 项，可用搜索缩小范围。</p>}
            </div>}
          </section>;
        })}
      </>}
    </div>
  </section>;
}

/** 侧栏原位展示的安排详情；详情尚未读到时显示读取中，读取失败由列表区的提示与刷新处理。 */
export function ScheduleRailDetail({ model, onClose, onSession, onInbox }: {
  model: SchedulesModel; onClose: () => void; onSession: (id: string) => void; onInbox: (id: string | null) => void;
}) {
  const current = model.current;
  if (!current) return <section className="schedule-detail schedule-detail-empty" aria-label="安排详情" onKeyDown={(event) => {
    if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); onClose(); }
  }}>
    <header className="schedule-detail-header"><div><h2>安排详情</h2></div><TaskIconButton label="关闭安排详情" onClick={onClose}><X /></TaskIconButton></header>
    {model.error ? <p role="alert" className="schedule-muted">{model.error} <button type="button" className="inline-link" onClick={model.retry}>刷新安排</button></p> : <p role="status" className="loading-reveal">正在读取安排详情…</p>}
  </section>;
  return <ScheduleDetailView detail={current} locked={model.locked} historyOffset={model.historyOffset} onHistory={model.setHistoryOffset} onClose={onClose}
    onEdit={() => model.openEditor(current.schedule)} onControl={(operation) => void model.control(current.schedule, operation, !!current.active)} onSession={onSession} onInbox={onInbox} />;
}

/** 新建或编辑安排的对话框；标题沿用“新建安排 / 编辑安排”。 */
export function ScheduleEditorHost({ model }: { model: SchedulesModel }) {
  return model.editor && model.context ? <ScheduleEditor key={model.editor.key} schedule={model.editor.schedule} context={model.context} disabled={model.locked} onSave={model.save} onClose={model.closeEditor} /> : null;
}

function ActionIcon({ kind }: { kind: Schedule['action']['kind'] }) {
  return kind === 'agent' ? <Bot aria-hidden="true" /> : <Bell aria-hidden="true" />;
}

function StatePill({ label, tone, spinning = false }: { label: string; tone: Tone; spinning?: boolean }) {
  return <span className={`schedule-pill ${tone}`}>{spinning && <LoaderCircle className="spin" aria-hidden="true" />}{label}</span>;
}

/** 一行一个安排：名称与规则、下次时间、最近一轮结果，行尾直接启停。 */
function ScheduleRow({ item, locked, onSelect, onToggle }: { item: ListItem; locked: boolean; onSelect: (trigger: HTMLElement) => void; onToggle: () => void }) {
  const toggleable = item.state === 'active' || item.state === 'paused';
  const rule = describeRule(item.rule);
  const nextTime = item.nextAt ? formatAt(item.nextAt, item.timeZone) : null;
  const sub = nextTime ? `${rule} · 下次 ${nextTime}` : item.state === 'paused' ? `${rule} · 暂停中` : rule;
  return <div className={`schedule-row ${item.state}`} data-schedule-id={item.scheduleId}>
    <button type="button" className="schedule-row-main" aria-label={`查看安排：${item.name}`} onClick={(event) => onSelect(event.currentTarget)}>
      <span className={`schedule-kind ${item.action.kind}`}><ActionIcon kind={item.action.kind} /></span>
      <span className="schedule-row-name"><strong title={item.name}>{item.name}</strong><small title={sub}>
        {item.nextAt ? <>{rule} · 下次 <time dateTime={item.nextAt}>{nextTime}</time></> : sub}
      </small></span>
    </button>
    {toggleable && <span className="schedule-row-switch">
      <Tooltip content={item.state === 'active' ? '暂停安排' : '启用安排'}>
        <button type="button" role="switch" className="preference-switch" aria-checked={item.state === 'active'} aria-label={`${item.name} 启用`} disabled={locked} onClick={onToggle}><span aria-hidden="true" /></button>
      </Tooltip>
    </span>}
  </div>;
}

export function ScheduleDetailView({ detail, locked, historyOffset, onHistory, onClose, onEdit, onControl, onSession, onInbox }: {
  detail: ScheduleDetail; locked: boolean; historyOffset: number; onHistory: (offset: number) => void; onClose: () => void;
  onEdit: () => void; onControl: (operation: ControlSchedule['operation']) => void;
  onSession: (id: string) => void; onInbox: (id: string | null) => void;
}) {
  const { schedule, active: busy, history, preview } = detail;
  const agents = useAgents(), { ensureLoaded } = useWorkspaces();
  const workspaces = useNamedWorkspaces(), deletedProjects = useDeletedProjects();
  useEffect(() => { if (schedule.action.kind === 'agent') void ensureLoaded().catch(() => {}); }, [schedule.action.kind, ensureLoaded]);
  const action = schedule.action;
  const project = action.kind === 'agent' && action.projectId ? workspaces?.find((workspace) => workspace.project?.projectId === action.projectId)?.project : null;
  const projectDeleted = deletedProjects?.some((item) => item.projectId === project?.projectId);
  const live = schedule.state !== 'deleted';
  const busyLabel = busy && occurrenceLabel(busy.status, action.kind);

  return <section className="schedule-detail" aria-label="安排详情" data-schedule-state={schedule.state} onKeyDown={(event) => {
    // 侧栏详情内的 Esc 只收起详情、回到侧栏总览，不离开管理页。
    if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); onClose(); }
  }}>
    <header className="schedule-detail-header">
      <span className={`schedule-kind ${action.kind}`}><ActionIcon kind={action.kind} /></span>
      <div>
        <h2>{schedule.name}</h2>
        <p>{ACTION_LABELS[action.kind]} · {describeRule(schedule.rule)}{schedule.legacyReminderId ? ' · 由旧提醒迁移' : ''}</p>
      </div>
      <StatePill {...SCHEDULE_STATES[schedule.state]} />
      <TaskIconButton label="关闭安排详情" onClick={onClose}><X /></TaskIconButton>
    </header>

    {live && <div className="schedule-detail-actions">
      {schedule.state !== 'completed' && <button type="button" className="secondary-button compact" disabled={locked} onClick={() => onControl(schedule.state === 'active' ? 'pause' : 'enable')}>{schedule.state === 'active' ? <><Pause aria-hidden="true" />暂停</> : <><Play aria-hidden="true" />启用</>}</button>}
      <Tooltip content="不改变原计划的下次时间">
        <button type="button" className="secondary-button compact" disabled={locked} onClick={() => onControl('trigger')}><Zap aria-hidden="true" />立即执行一次</button>
      </Tooltip>
      {schedule.state !== 'completed' && <button type="button" className="secondary-button compact" disabled={locked} onClick={onEdit}><Pencil aria-hidden="true" />编辑</button>}
      {/* 删除不会替你停止执行：本轮未结束时先停止或等待结束。 */}
      <Tooltip content={busy ? `这一轮仍${busyLabel}，请先停止本次或等待结束` : undefined}>
        <button type="button" className="schedule-delete-button" disabled={locked || !!busy} onClick={() => onControl('delete')}><Trash2 aria-hidden="true" />删除</button>
      </Tooltip>
    </div>}

    <div className="schedule-detail-scroll">
      {busy && <ActiveOccurrence occurrence={busy} schedule={schedule} locked={locked} onStop={() => onControl('stop')} onSession={onSession} onInbox={onInbox} />}

      {live && <section className="schedule-section" aria-label="接下来">
        <h3>
          <CalendarClock aria-hidden="true" />接下来
          <span className="schedule-zone-inline" title={timeZoneLabel(schedule.timeZone)}><Globe aria-hidden="true" />{timeZoneLabel(schedule.timeZone)}</span>
        </h3>
        {schedule.state === 'paused' ? <p className="schedule-muted">已暂停，不会触发。启用后从未来的时间继续，暂停期间的轮次按“错过的时间”处理。</p>
          : schedule.state === 'completed' || !preview.length ? <p className="schedule-muted">不再触发。</p>
            : <ol className="schedule-upcoming">{preview.map((item, index) => <li key={item.scheduledAt} className={index === 0 ? 'next' : undefined}>
              <time dateTime={item.scheduledAt}>{formatAt(item.scheduledAt, schedule.timeZone)}</time>
              {/* 不重叠：这一轮到时仍未结束，下一次就记为跳过。 */}
              {index === 0 && busy ? <small>本轮仍{busyLabel}时将跳过</small> : item.skipReason ? <small>夏令时不存在，将跳过并记录</small> : index === 0 ? <em className="schedule-next-tag">下次触发</em> : null}
            </li>)}</ol>}
      </section>}

      <section className="schedule-section" aria-label="配置">
        <h3>
          {action.kind === 'agent' ? '执行内容' : '提醒内容'}
          {action.kind === 'agent' && <InfoTip label="运行策略说明">
            每次额度 {durationLabel(action.budget.maxMillis)}（输出 {bytesLabel(action.budget.maxOutputBytes)}，最多 {action.budget.maxToolCalls} 次工具调用）；新建独立会话，不继承上一轮历史；错过时间：{MISSED_POLICIES[schedule.missedPolicy].label}；上一轮未结束时本轮跳过；结果均在 Inbox 生成通知，不外发。
          </InfoTip>}
        </h3>
        <blockquote className="schedule-content">{action.kind === 'agent' ? action.instruction : action.text}</blockquote>
        <dl className="schedule-facts">
          {action.kind === 'agent' ? <>
            <Fact label="执行范围">{action.projectId ? `${project?.name ?? '项目已失效'}${projectDeleted ? '（已删除）' : ''} · ${action.directory ?? '项目主目录'}` : '独立执行目录'}</Fact>
            <Fact label="智能体">{agents?.agents.some((agent) => agent.agentId === action.agentId && !agent.fixed) ? agentName(agents, action.agentId) : `当前不可用（${action.agentId}），到时会明确失败`}</Fact>
          </> : <>
            <Fact label="通知方式">到点在 Inbox 生成通知；已启用的渠道（如微信）发送副本</Fact>
            <Fact label="错过时间">{MISSED_POLICIES[schedule.missedPolicy].label}</Fact>
          </>}
        </dl>
      </section>

      <section className="schedule-section" aria-label="触发记录">
        <h3>触发记录<span>{history.total} 次</span></h3>
        {history.items.length ? <ol className={`schedule-history${history.total > HISTORY_SIZE ? ' paginated' : ''}`}>{history.items.map((item) => <OccurrenceRow key={item.occurrenceId} item={item} schedule={schedule} onSession={onSession} onInbox={onInbox} />)}</ol>
          : <p className="schedule-muted">还没有触发过。</p>}
        {(historyOffset > 0 || history.nextOffset !== null) && <div className="schedule-pagination">
          {history.items.length > 0 && <small>第 {historyOffset + 1}–{historyOffset + history.items.length} / {history.total} 次</small>}
          <Tooltip content="较新记录">
            <button type="button" aria-label="较新记录" disabled={!historyOffset} onClick={() => onHistory(Math.max(0, historyOffset - HISTORY_SIZE))}><ChevronLeft aria-hidden="true" /></button>
          </Tooltip>
          <Tooltip content="更早记录">
            <button type="button" aria-label="更早记录" disabled={history.nextOffset === null} onClick={() => onHistory(history.nextOffset!)}><ChevronRight aria-hidden="true" /></button>
          </Tooltip>
        </div>}
      </section>
    </div>
  </section>;
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return <div><dt>{label}</dt><dd>{children}</dd></div>;
}

/** 正在占用这一安排的触发：执行中可停止；等待人工处理去 Inbox；结果未知只读核对。 */
function ActiveOccurrence({ occurrence, schedule, locked, onStop, onSession, onInbox }: {
  occurrence: ScheduleOccurrence; schedule: Schedule; locked: boolean;
  onStop: () => void; onSession: (id: string) => void; onInbox: (id: string | null) => void;
}) {
  const { items } = useTaskRequests();
  // 等待中的执行尚无通知，按执行身份定位原请求；它可能还没纳入 Inbox 列表。
  const requestId = items.find(item => item.status === 'pending' && item.scheduleInput?.occurrenceId === occurrence.occurrenceId)?.id;
  const meta = OCCURRENCE_STATES[occurrence.status];
  const note = occurrence.status === 'reconcile' ? '执行结果或停止事实尚未确认，安排保持占用。请打开原会话核对；系统不会重放本次或开始新一轮。'
    : occurrence.status === 'waiting' ? '需要你的回应才能继续，等待时间计入本轮时长额度。'
      : occurrence.status === 'stopping' ? '正在停止，确认后释放占用。' : null;
  return <section className={`schedule-active ${meta.tone}`} aria-label="当前这一轮" data-occurrence-status={occurrence.status}>
    <div className="schedule-active-heading">
      {occurrence.status === 'running' ? <LoaderCircle className="spin" aria-hidden="true" /> : <CircleAlert aria-hidden="true" />}
      <strong>{occurrence.source === 'manual' ? '手动执行' : '本轮'} · {occurrenceLabel(occurrence.status, schedule.action.kind)}</strong>
      <time dateTime={occurrence.startedAt ?? occurrence.plannedAt}>{formatAt(occurrence.startedAt ?? occurrence.plannedAt, schedule.timeZone)} 开始</time>
    </div>
    {(occurrence.reason || note) && <p>{occurrence.reason || note}</p>}
    <div className="schedule-active-actions">
      {occurrence.status === 'waiting' && <button type="button" className="secondary-button compact" onClick={() => onInbox(requestId ?? occurrence.notificationId)}><Inbox aria-hidden="true" />去 Inbox 处理</button>}
      {occurrence.sessionId && <button type="button" className="secondary-button compact" onClick={() => onSession(occurrence.sessionId!)}><MessageSquare aria-hidden="true" />{occurrence.status === 'reconcile' ? '进入会话核对' : '查看执行会话'}</button>}
      {['pending', 'running', 'waiting'].includes(occurrence.status) && <button type="button" className="secondary-button compact danger" disabled={locked} onClick={onStop}><Square aria-hidden="true" />停止本次</button>}
    </div>
    {occurrence.status !== 'reconcile' && <small>停止本次只结束这一轮，不暂停安排。</small>}
  </section>;
}

function OccurrenceRow({ item, schedule, onSession, onInbox }: { item: ScheduleOccurrence; schedule: Schedule; onSession: (id: string) => void; onInbox: (id: string | null) => void }) {
  const minutes = item.startedAt && item.endedAt ? Math.max(0, Math.round((Date.parse(item.endedAt) - Date.parse(item.startedAt)) / 60_000)) : null;
  const text = item.summary || item.reason;
  return <li className="schedule-occurrence" data-occurrence-status={item.status}>
    <div className="schedule-occurrence-head">
      <time dateTime={item.plannedAt}>{formatAt(item.plannedAt, schedule.timeZone)}</time>
      {item.source === 'manual' && <span className="schedule-source">手动</span>}
      <StatePill label={occurrenceLabel(item.status, schedule.action.kind)} tone={OCCURRENCE_STATES[item.status].tone} spinning={item.status === 'running'} />
      {minutes !== null && schedule.action.kind === 'agent' && <span className="schedule-duration">用时 {minutes || '<1'} 分钟</span>}
    </div>
    {text && <p title={text}>{text}</p>}
    {(item.sessionId || item.notificationId) && <div className="schedule-occurrence-links">
      {item.sessionId && <button type="button" className="inline-link" onClick={() => onSession(item.sessionId!)}><MessageSquare aria-hidden="true" />执行会话</button>}
      {item.notificationId && <button type="button" className="inline-link" onClick={() => onInbox(item.notificationId)}><Inbox aria-hidden="true" />Inbox 通知</button>}
    </div>}
  </li>;
}
