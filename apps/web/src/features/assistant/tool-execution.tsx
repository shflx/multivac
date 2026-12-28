import {
  CheckCircle2,
  ChevronRight,
  ChevronUp,
  CircleAlert,
  LoaderCircle,
  MoreHorizontal,
  ShieldAlert,
  ShieldX,
} from 'lucide-react';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { ASSISTANT_FAILURE_REASON_UNAVAILABLE } from '@multivac/contracts';
import { formatRunDuration, runTraceExpandable, runTraceSummary, type RunTraceTiming } from './run-trace-summary.js';
import {
  awaitingAuthorization,
  interleaveRunTraceNotes,
  renderableRunTraceEntries,
  toolExecutionStateLabel,
  type RunTrace,
  type ToolExecution,
} from './tool-executions.js';
import type { VisibleAssistantMessage } from './streaming-messages.js';
import { approvalLabel, reviewSummary } from './tool-authorizations.js';
import { NativeSearchEvidenceView } from './native-search-evidence.js';
import { ObjectRefLinks } from './object-links.js';
import { ImageGallery, type ImageSource } from './image-gallery.js';
import { MultivacIcon } from '../../components/multivac-icon.js';
import { Tooltip } from '../../components/tooltip.js';

interface ToolExecutionGroupProps {
  records: readonly ToolExecution[];
  trace?: RunTrace;
  /** 本轮最终回复之前的助手正文，作为过程说明与思考、工具按时间排列。 */
  notes?: readonly VisibleAssistantMessage[];
  images?: ImageSource[];
  replyVisible: boolean;
  unanchored?: boolean;
  /** 在轨迹摘要左侧展示助手头像，由本轮轨迹承接整轮头像归属。 */
  showAvatar?: boolean;
  /** 尚无服务端轨迹时，由当前命令的运行反馈提供状态。 */
  feedbackStatus?: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';
  /** 任务会话中合并到本轮轨迹里的系统指令（如“第 1 轮”）。 */
  taskCommand?: { text: string; label: string; first: boolean; time?: string };
  /** 可打开的工具行（如委派子智能体）：按调用 ID 给出进度说明与打开方式。 */
  toolLinks?: ReadonlyMap<string, ToolLink>;
  /** 历史快照尚未包含工具记录时，归属本轮轨迹的补充可点链接（如子智能体委派）。 */
  extraToolLinks?: readonly { toolCallId: string; link: ToolLink }[];
  /** 独立卡片仍参与轨迹的排序和状态推导，不重复展示工具行。 */
  separateCalls?: ReadonlySet<string>;
}

/** text 替代工具行的入参摘要；state 决定图标与配色，按被打开对象的真实状态给出。 */
export interface ToolLink {
  label: string;
  action?: string;
  actor?: string;
  text: string;
  title?: string;
  status: string;
  meta?: string;
  statusTitle?: string;
  state: 'running' | 'succeeded' | 'failed';
  open: () => void;
  /** 该委派再次委派出的第二层，缩进列在其下。 */
  nested?: readonly { toolCallId: string; link: ToolLink }[];
}

/** 超过 3 行阈值的思考段落允许在展开轨迹内行内折叠，避免长推理淹没工具步骤。 */
export function shouldClampRunTraceThinking(text: string): boolean {
  return text.length > 165 || text.split('\n').length >= 4;
}

/** 将“动作 + 对象”格式的工具摘要拆出动作词与目标参数，提升扫视层级。 */
export function splitToolLabel(text: string): { action: string; target: string; isCodeTarget: boolean } | null {
  const match = /^([\u4e00-\u9fff]{2,8})\s+(.+)$/u.exec(text);
  if (!match) return null;
  const action = match[1]!;
  const target = match[2]!;
  return { action, target, isCodeTarget: !/[\u4e00-\u9fff]/u.test(target) };
}

/**
 * 解析 skill_load 结果摘要：新版含人类可读名称时提至左侧目标位展示，
 * 旧版历史记录中的原始 UUID@version 摘要直接隐去，避免右侧出现无意义长串。
 */
function skillLoadSummaryInfo(record: ToolExecution): { skillName: string | null; suppressRightSummary: boolean } {
  if (record.toolName !== 'skill_load' || record.status !== 'succeeded') {
    return { skillName: null, suppressRightSummary: false };
  }
  const summary = record.result?.summary ?? '';
  const named = /^已加载 Skill「(.+)」$/u.exec(summary);
  if (named) return { skillName: named[1]!, suppressRightSummary: true };
  if (summary === '已加载 Skill' || /^已加载 Skill [0-9a-f-]{8,}@/iu.test(summary)) {
    return { skillName: null, suppressRightSummary: true };
  }
  return { skillName: null, suppressRightSummary: false };
}

function renderToolLabel(text: string, allowSplit: boolean) {
  // 只有服务端按“动作 + 关键参数”生成的 detail 才拆出动作词与目标；displayName（如“加载 Skill”“查询 Inbox”）保持整体。
  const parts = allowSplit ? splitToolLabel(text) : null;
  if (!parts) {
    return (
      <Tooltip content={text} align="start">
        <span className="run-trace-tool-label">{text}</span>
      </Tooltip>
    );
  }
  return (
    <Tooltip content={text} align="start">
      <span className="run-trace-tool-label">
        <strong className="run-trace-tool-action">{parts.action}</strong>{' '}
        <bdi className={`run-trace-tool-target${parts.isCodeTarget ? ' mono' : ''}`}>{parts.target}</bdi>
      </span>
    </Tooltip>
  );
}

/** 轨迹摘要左侧图标口径：运行中转圈、等待授权显示告警盾（绝不转圈）、失败显示错误图标，其余保持静默。 */
export function runTraceSummaryIconKind(state: {
  failed: boolean;
  cancelled: boolean;
  isRunning: boolean;
  waitingForAuthorization: boolean;
}): 'failed' | 'awaiting' | 'running' | 'none' {
  if (state.failed) return 'failed';
  if (state.waitingForAuthorization) return 'awaiting';
  if (state.isRunning && !state.cancelled) return 'running';
  return 'none';
}

/** 工具行的图标与样式状态：待授权与未获批准的调用各有自己的样式，不显示执行中的旋转图标。 */
function toolRowState(record: ToolExecution): { className: string; Icon: typeof CheckCircle2 } {
  if (record.status === 'awaiting_authorization') return { className: 'awaiting-authorization', Icon: ShieldAlert };
  const authorization = record.authorization?.status;
  if (authorization && authorization !== 'pending' && authorization !== 'approved') {
    return { className: 'not-authorized', Icon: ShieldX };
  }
  if (record.status === 'failed') return { className: 'failed', Icon: CircleAlert };
  if (record.status === 'running') return { className: 'running', Icon: LoaderCircle };
  return { className: 'succeeded', Icon: CheckCircle2 };
}

/** 工具单步耗时：不足 1 秒显示 `<1s`，满 1 秒按 `M:SS`；起止时间缺失或无效时返回 null。 */
export function formatToolDuration(startedAt: string | null | undefined, endedAt: string | null | undefined): string | null {
  if (!startedAt || !endedAt) return null;
  const elapsedMs = Date.parse(endedAt) - Date.parse(startedAt);
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return null;
  if (elapsedMs < 1000) return '<1s';
  const seconds = Math.floor(elapsedMs / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** 运行中工具的实时耗时时钟（仅单步运行时启动定时器）。 */
function ToolElapsedClock({ startedAt, fallback }: { startedAt: string; fallback: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!Number.isFinite(Date.parse(startedAt))) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);
  return <>{formatToolDuration(startedAt, new Date(now).toISOString()) ?? fallback}</>;
}

/** 时钟只更新摘要，避免每秒重新渲染整段思考与工具内容；恢复时沿用服务端开始时间。 */
function RunTraceSummary({ timing, prefix }: { timing: RunTraceTiming; prefix?: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!timing.running || timing.awaitingAuthorization || !timing.startedAt || !Number.isFinite(Date.parse(timing.startedAt))) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [timing.running, timing.awaitingAuthorization, timing.startedAt]);
  const summary = runTraceSummary(timing, now);
  return <span>{prefix ? `${prefix} · ${summary}` : summary}</span>;
}

/** 原型中的运行 Trace：摘要展示思考中或用时，展开后展示阶段说明和工具步骤。 */
export function ToolExecutionGroup({ records, trace, notes = [], images = [], feedbackStatus, replyVisible, unanchored = false, showAvatar = false, taskCommand, toolLinks, extraToolLinks = [], separateCalls }: ToolExecutionGroupProps) {
  const running = records.some((record) =>
    record.status === 'running' || record.status === 'awaiting_authorization')
    || extraToolLinks.some((item) => item.link.state === 'running');
  const traceStatus = trace?.status ?? feedbackStatus ?? (running ? 'running' : 'unknown');
  const isRunning = traceStatus === 'running';
  const failed = traceStatus === 'failed';
  const cancelled = traceStatus === 'cancelled';
  // 等待授权时本轮既不在思考也不在执行，摘要如实说明，不显示运行中的强调色。
  const waitingForAuthorization = isRunning && awaitingAuthorization(records);
  // 失败原因默认展开；其他轨迹在挂载时已有回复则直接收起。
  const [open, setOpen] = useState(failed || isRunning && !replyVisible);
  const [expandedThoughts, setExpandedThoughts] = useState<Record<string, boolean>>({});
  const openedForRun = useRef(isRunning && !replyVisible);

  useEffect(() => {
    // 先出现部分回复再失败时，也展开所属原因，不受回复自动收起逻辑影响。
    if (failed) {
      openedForRun.current = false;
      setOpen(true);
      return;
    }
    if (replyVisible) {
      if (openedForRun.current) {
        openedForRun.current = false;
        setOpen(false);
      }
      return;
    }
    if (isRunning) {
      openedForRun.current = true;
      setOpen(true);
      return;
    }
  }, [failed, isRunning, replyVisible]);
  const recordsById = new Map(records.map((record) => [record.toolCallId, record]));
  const ordered = interleaveRunTraceNotes(renderableRunTraceEntries(trace, records), notes, records);
  const entries = separateCalls ? ordered.filter(entry => entry.kind !== 'tool' || !separateCalls.has(entry.toolCallId)) : ordered;
  const renderedCallIds = new Set(entries.flatMap((entry) => entry.kind === 'tool' ? [entry.toolCallId] : []));
  const extraLinks = extraToolLinks.filter((item) => !renderedCallIds.has(item.toolCallId));
  // 历史失败必须在所属轨迹内保留原因入口；进行中的提示仍由当前状态条负责。
  const waitingForContent = ordered.length === 0 && extraLinks.length === 0 && images.length === 0 && isRunning;
  // 失败说明与任务系统指令也是可展开内容，没有工具或思考时仍可查看。
  const expandable = failed || Boolean(taskCommand) || runTraceExpandable({ running: waitingForContent, entryCount: entries.length + extraLinks.length + images.length });

  function renderLinkedTool(toolCallId: string, link: ToolLink): ReactNode {
    const LinkIcon = link.state === 'running' ? LoaderCircle : link.state === 'failed' ? CircleAlert : CheckCircle2;
    const statusTitle = link.statusTitle ?? [link.status, link.meta].filter(Boolean).join(' · ');
    const row = (
      <button
        type="button"
        className={`run-trace-tool linked ${link.state}`}
        data-tool-call-id={toolCallId}
        key={`tool:${toolCallId}`}
        aria-label={link.label}
        aria-haspopup="dialog"
        onClick={link.open}
      >
        <LinkIcon className={link.state === 'running' ? 'status-spinner' : ''} aria-hidden="true" />
        <Tooltip content={link.title ?? link.text} align="start">
          <span className="run-trace-tool-label run-trace-link-label">
            {(link.action || link.actor) && (
              <bdi className="run-trace-link-prefix">
                {link.action && <strong className="run-trace-tool-action">{link.action}</strong>}
                {link.action && link.actor && <bdi className="run-trace-link-sep" aria-hidden="true">·</bdi>}
                {link.actor && <strong className="run-trace-tool-actor">{link.actor}</strong>}
              </bdi>
            )}
            <bdi className="run-trace-tool-target">{link.text}</bdi>
          </span>
        </Tooltip>
        <Tooltip content={statusTitle} align="end">
          <em className="run-trace-link-status">
            {link.status && <bdi className="run-trace-link-primary">{link.status}</bdi>}
            {link.status && link.meta && <bdi className="run-trace-link-sep" aria-hidden="true">·</bdi>}
            {link.meta && <small className="run-trace-link-meta">{link.meta}</small>}
          </em>
        </Tooltip>
      </button>
    );
    if (!link.nested?.length) return row;
    return <Fragment key={`tool:${toolCallId}`}>
      {row}
      <div className="run-trace-nested" role="group" aria-label={`第二层委派：${link.text}`}>
        {link.nested.map(child => renderLinkedTool(child.toolCallId, child.link))}
      </div>
    </Fragment>;
  }

  function toolEntry(record: ToolExecution) {
    const { className, Icon } = toolRowState(record);
    // 批准依据：用户在卡上批准的范围，或按已记住的授权放行（没有出现授权卡）。
    const approval = record.authorization?.status === 'approved' ? record.authorization.approval : null;
    // 审核模型的结论（模型、结果、用时与理由）放在悬停说明里，工具行只写最终来源。
    const review = record.authorization?.review;
    const link = toolLinks?.get(record.toolCallId);
    if (link) return renderLinkedTool(record.toolCallId, link);
    if (record.toolName === 'native_web_search') {
      const evidence = record.result?.nativeSearch;
      const doneDuration = evidence && !record.durationUnknown ? formatToolDuration(record.startedAt, record.endedAt) : null;
      const label = record.status === 'running'
        ? (!record.durationUnknown ? <ToolElapsedClock startedAt={record.startedAt} fallback="搜索中" /> : '搜索中')
        : evidence ? (doneDuration ?? '已完成')
          : cancelled ? '已中断' : '搜索失败或未完成';
      return <div key={`tool:${record.toolCallId}`} className={`run-trace-search ${className}`} data-tool-call-id={record.toolCallId}>
        <div className={`run-trace-tool ${className}`}><Icon className={className === 'running' ? 'status-spinner' : ''} aria-hidden="true" />
          {renderToolLabel(record.result?.summary ?? record.displayName, Boolean(record.result?.summary))}<em>{label}</em></div>
        {evidence && <NativeSearchEvidenceView evidence={evidence} />}
      </div>;
    }
    const stateLabel = toolExecutionStateLabel(record);
    const duration = record.status === 'succeeded' && !record.durationUnknown
      ? formatToolDuration(record.startedAt, record.endedAt)
      : null;
    const liveClock = record.status === 'running' && !record.durationUnknown;
    const skillLoad = skillLoadSummaryInfo(record);
    // 兼容历史记录中与“已完成”语义重复的泛化摘要，以及 skill_load 的 UUID@version 噪音摘要。
    const resultSummary = record.status === 'succeeded'
      && record.result
      && !skillLoad.suppressRightSummary
      && record.result.summary !== stateLabel
      && record.result.summary !== '网页搜索已完成'
      ? record.result.summary
      : '';
    return (
      <div
        className={`run-trace-tool ${className}`}
        data-tool-call-id={record.toolCallId}
        key={`tool:${record.toolCallId}`}
      >
        <Icon className={className === 'running' ? 'status-spinner' : ''} aria-hidden="true" />
        {skillLoad.skillName ? (
          <Tooltip content={`${record.displayName} ${skillLoad.skillName}`} align="start">
            <span className="run-trace-tool-label">
              <strong className="run-trace-tool-action">{record.displayName}</strong>{' '}
              <bdi className="run-trace-tool-target">{skillLoad.skillName}</bdi>
            </span>
          </Tooltip>
        ) : renderToolLabel(record.detail ?? record.displayName, Boolean(record.detail))}
        <Tooltip
          content={[
            stateLabel,
            ...(duration ? [duration] : []),
            ...(approval ? [approvalLabel(approval)] : []),
            ...(review ? [reviewSummary(review)] : []),
            ...(resultSummary ? [resultSummary] : []),
          ].join(' · ')}
          align="end"
        >
          <em>
            {liveClock ? <ToolElapsedClock startedAt={record.startedAt} fallback={stateLabel} /> : (duration ?? stateLabel)}
            {approval && <small className="run-trace-approval"> · {approvalLabel(approval)}</small>}
            {/* 内部工具的结果摘要（如“共 2 个工作区”），来自服务端公开的结果，不含工具原始输出。 */}
            {resultSummary && (
              <small className="run-trace-result"> · {resultSummary}</small>
            )}
          </em>
        </Tooltip>
        {/* 结果涉及的会话与项目：可以点开（会话在工作区打开，项目打开设置 · 项目）。 */}
        {record.status === 'succeeded' && record.result && <ObjectRefLinks refs={record.result.refs} />}
      </div>
    );
  }

  // 停止时还没有任何思考或工具步骤：轨迹没有可看的内容，取消结果已由输入区状态条说明，不再单独占一行。
  if (cancelled && !expandable) return null;

  const cancelledDuration = cancelled && (entries.length + images.length > 0) && trace?.startedAt && trace?.endedAt
    ? formatRunDuration(trace.startedAt, trace.endedAt)
    : null;
  const roundTime = taskCommand?.time ?? '';
  const roundPrefix = taskCommand?.label;
  const summaryIcon = runTraceSummaryIconKind({ failed, cancelled, isRunning, waitingForAuthorization });

  return (
    <details
      className={`run-trace ${waitingForAuthorization ? 'awaiting-authorization' : traceStatus}${expandable ? '' : ' empty'}${taskCommand && !taskCommand.first ? ' task-round-next' : ''}`}
      data-run-command-id={trace?.commandId}
      data-timeline-time={roundTime || undefined}
      aria-label={unanchored ? '未关联消息的历史运行记录' : undefined}
      open={open && expandable}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary onClick={expandable ? undefined : (event) => event.preventDefault()}>
        {showAvatar && <i className="avatar run-trace-avatar" aria-hidden="true"><MultivacIcon /></i>}
        {summaryIcon === 'failed' ? <CircleAlert className="run-trace-summary-icon" aria-hidden="true" />
          : summaryIcon === 'awaiting' ? <ShieldAlert className="run-trace-summary-icon" aria-hidden="true" />
          : summaryIcon === 'running' ? <LoaderCircle className="run-trace-summary-icon status-spinner" aria-hidden="true" />
          : null}
        {failed ? <span>{roundPrefix ? `${roundPrefix} · ` : ''}{unanchored ? '历史处理失败 · 查看原因' : '处理失败 · 查看原因'}</span>
          : cancelled && !taskCommand ? <span>{cancelledDuration ? `已停止 · 用时 ${cancelledDuration}` : '已停止'}</span>
          : <RunTraceSummary {...(roundPrefix ? { prefix: roundPrefix } : {})} timing={{ running: isRunning, awaitingAuthorization: waitingForAuthorization,
            startedAt: trace?.startedAt, endedAt: trace?.endedAt }} />}
        {expandable && <ChevronRight className="disclosure-chevron" aria-hidden="true" />}
      </summary>
      {expandable && <div className="run-trace-content">
        {taskCommand && (
          <details className="run-trace-command">
            <summary>
              <span>系统指令</span>
              <ChevronRight className="disclosure-chevron" aria-hidden="true" />
            </summary>
            <p className="run-trace-thought">{taskCommand.text}</p>
          </details>
        )}
        {failed && <div className="run-failure-reason" role="note" aria-label="本次运行失败原因">
          <p className="run-trace-thought">{trace?.error?.message ?? ASSISTANT_FAILURE_REASON_UNAVAILABLE}</p>
        </div>}
        {waitingForContent && (
          <p className="run-trace-thought muted">正在等待模型输出…</p>
        )}
        {entries.map((entry, index) => {
          if (entry.kind === 'thinking') {
            const thoughtKey = `thinking:${entry.cursor}:${index}`;
            const text = `${entry.text}${entry.truncated ? '\n…（思考内容已截断）' : ''}`;
            // 正在流式输出的末尾思考段保持完全可见；较早或已结束的超长思考段支持行内折叠。
            const collapsible = !(isRunning && index === entries.length - 1) && shouldClampRunTraceThinking(text);
            if (!collapsible) {
              return <p className="run-trace-thought" key={thoughtKey}>{text}</p>;
            }
            const expanded = Boolean(expandedThoughts[thoughtKey]);
            const toggleThought = () => setExpandedThoughts((current) => ({ ...current, [thoughtKey]: !current[thoughtKey] }));
            if (!expanded) {
              return (
                <Tooltip key={thoughtKey} content="展开思考">
                  <button
                    type="button"
                    className="run-trace-thought-inline"
                    aria-expanded={false}
                    aria-label="展开完整思考"
                    onClick={toggleThought}
                  >
                    <span className="run-trace-thought run-trace-thought-3line">{text}</span>
                    <span className="run-trace-thought-more" aria-hidden="true">
                      <span className="run-trace-thought-pill"><MoreHorizontal size={12} /></span>
                    </span>
                  </button>
                </Tooltip>
              );
            }
            return (
              <p className="run-trace-thought" key={thoughtKey}>
                {text}
                <Tooltip content="收起思考">
                  <button
                    type="button"
                    className="run-trace-thought-pill collapse-btn"
                    aria-expanded={true}
                    aria-label="收起思考"
                    onClick={toggleThought}
                  >
                    <ChevronUp size={11.5} aria-hidden="true" />
                  </button>
                </Tooltip>
              </p>
            );
          }
          if (entry.kind === 'note') {
            // 过程说明与思考同样呈现为普通段落；不是回复，不提供引用等操作。
            return (
              <p className="run-trace-thought run-trace-note" key={`note:${entry.message.id}`}>
                {entry.message.text}
              </p>
            );
          }
          return toolEntry(recordsById.get(entry.toolCallId)!);
        })}
        {extraLinks.map(({ toolCallId, link }) => renderLinkedTool(toolCallId, link))}
        {images.length > 0 && <ImageGallery sources={images} />}
      </div>}
    </details>
  );
}
