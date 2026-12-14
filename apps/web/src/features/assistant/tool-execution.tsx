import {
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  LoaderCircle,
  ShieldAlert,
  ShieldX,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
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

interface ToolExecutionGroupProps {
  records: readonly ToolExecution[];
  trace?: RunTrace;
  /** 本轮最终回复之前的助手正文，作为过程说明与思考、工具按时间排列。 */
  notes?: readonly VisibleAssistantMessage[];
  images?: ImageSource[];
  replyVisible: boolean;
  unanchored?: boolean;
  /** 尚无服务端轨迹时，由当前命令的运行反馈提供状态。 */
  feedbackStatus?: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';
  /** 任务会话中合并到本轮轨迹里的系统指令（如“第 1 轮”）。 */
  taskCommand?: { text: string; label: string; first: boolean; time?: string };
  /** 可打开的工具行（如委派子智能体）：按调用 ID 给出进度说明与打开方式。 */
  toolLinks?: ReadonlyMap<string, ToolLink>;
  /** 独立卡片仍参与轨迹的排序和状态推导，不重复展示工具行。 */
  separateCalls?: ReadonlySet<string>;
}

/** text 替代工具行的入参摘要；state 决定图标与配色，按被打开对象的真实状态给出。 */
export interface ToolLink { label: string; text: string; status: string; state: 'running' | 'succeeded' | 'failed'; open: () => void }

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
export function ToolExecutionGroup({ records, trace, notes = [], images = [], feedbackStatus, replyVisible, unanchored = false, taskCommand, toolLinks, separateCalls }: ToolExecutionGroupProps) {
  const running = records.some((record) =>
    record.status === 'running' || record.status === 'awaiting_authorization');
  const traceStatus = trace?.status ?? feedbackStatus ?? (running ? 'running' : 'unknown');
  const isRunning = traceStatus === 'running';
  const failed = traceStatus === 'failed';
  const cancelled = traceStatus === 'cancelled';
  // 等待授权时本轮既不在思考也不在执行，摘要如实说明，不显示运行中的强调色。
  const waitingForAuthorization = isRunning && awaitingAuthorization(records);
  // 失败原因默认展开；其他轨迹在挂载时已有回复则直接收起。
  const [open, setOpen] = useState(failed || isRunning && !replyVisible);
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
  // 历史失败必须在所属轨迹内保留原因入口；进行中的提示仍由当前状态条负责。
  const waitingForContent = ordered.length === 0 && images.length === 0 && isRunning;
  // 失败说明与任务系统指令也是可展开内容，没有工具或思考时仍可查看。
  const expandable = failed || Boolean(taskCommand) || runTraceExpandable({ running: waitingForContent, entryCount: entries.length + images.length });

  function toolEntry(record: ToolExecution) {
    const { className, Icon } = toolRowState(record);
    // 批准依据：用户在卡上批准的范围，或按已记住的授权放行（没有出现授权卡）。
    const approval = record.authorization?.status === 'approved' ? record.authorization.approval : null;
    // 审核模型的结论（模型、结果、用时与理由）放在悬停说明里，工具行只写最终来源。
    const review = record.authorization?.review;
    const link = toolLinks?.get(record.toolCallId);
    if (link) {
      const LinkIcon = link.state === 'running' ? LoaderCircle : link.state === 'failed' ? CircleAlert : CheckCircle2;
      return (
        <button type="button" className={`run-trace-tool linked ${link.state}`} data-tool-call-id={record.toolCallId}
          key={`tool:${record.toolCallId}`} aria-label={link.label} title={link.text} onClick={link.open}>
          <LinkIcon className={link.state === 'running' ? 'status-spinner' : ''} aria-hidden="true" />
          <span>{link.text}</span>
          <em>{link.status}</em>
          <ChevronRight className="run-trace-link-chevron" aria-hidden="true" />
        </button>
      );
    }
    if (record.toolName === 'native_web_search') {
      const evidence = record.result?.nativeSearch;
      const label = record.status === 'running' ? '搜索中' : evidence ? '已完成' : cancelled ? '已中断' : '搜索失败或未完成';
      return <div key={`tool:${record.toolCallId}`} data-tool-call-id={record.toolCallId}>
        <div className={`run-trace-tool ${className}`}><Icon aria-hidden="true" />
          <span>{record.result?.summary ?? record.displayName}</span><em>{label}</em></div>
        {evidence && <NativeSearchEvidenceView evidence={evidence} />}
      </div>;
    }
    const stateLabel = toolExecutionStateLabel(record);
    // 兼容历史记录中与“已完成”语义重复的泛化摘要，避免出现“已完成 · 网页搜索已完成”。
    const resultSummary = record.status === 'succeeded' && record.result && record.result.summary !== stateLabel && record.result.summary !== '网页搜索已完成'
      ? record.result.summary
      : '';
    return (
      <div
        className={`run-trace-tool ${className}`}
        data-tool-call-id={record.toolCallId}
        key={`tool:${record.toolCallId}`}
      >
        <Icon className={className === 'running' ? 'status-spinner' : ''} aria-hidden="true" />
        <span title={record.detail ?? record.displayName}>{record.detail ?? record.displayName}</span>
        <em title={[
          stateLabel,
          ...(approval ? [approvalLabel(approval)] : []),
          ...(review ? [reviewSummary(review)] : []),
          ...(resultSummary ? [resultSummary] : []),
        ].join(' · ')}>
          {stateLabel}
          {approval && <small className="run-trace-approval"> · {approvalLabel(approval)}</small>}
          {/* 内部工具的结果摘要（如“共 2 个工作区”），来自服务端公开的结果，不含工具原始输出。 */}
          {resultSummary && (
            <small className="run-trace-result"> · {resultSummary}</small>
          )}
        </em>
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
        {entries.map((entry, index) => entry.kind === 'thinking' ? (
          <p className="run-trace-thought" key={`thinking:${entry.cursor}:${index}`}>
            {entry.text}{entry.truncated ? '\n…（思考内容已截断）' : ''}
          </p>
        ) : entry.kind === 'note' ? (
          // 过程说明与思考同样呈现为普通段落；不是回复，不提供引用等操作。
          <p className="run-trace-thought run-trace-note" key={`note:${entry.message.id}`}>
            {entry.message.text}
          </p>
        ) : toolEntry(recordsById.get(entry.toolCallId)!))}
        {images.length > 0 && <ImageGallery sources={images} />}
      </div>}
    </details>
  );
}
