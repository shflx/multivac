import { ScrollArea } from '../../components/scroll-area.js';
import { Tooltip } from '../../components/tooltip.js';
import { SpeechInputButton } from '../speech/speech-input-button.js';
import { collaboration, roundKey, selectRound, selectTaskRound, subagentToolLink } from '../subagents/collaboration.js';
import { CollaborationBar } from '../subagents/collaboration-view.js';
import { useSubagents, useTaskRunDetail } from '../subagents/subagent-activity.js';
import { SubagentSessionView } from '../subagents/subagent-session-view.js';
import { FileDraftPreview, MessageFiles } from './file-input.js';
import { CompactFeedback } from './context-panel.js';
import { MessageActions } from './message-copy.js';
import { QueuedMessages } from './queued-messages.js';
import { CANCELLED_SEND_ERRORS } from './command-feedback.js';
import type { ComposerCommand } from '../skills/skill-picker.js';
import type { SessionContext } from './session-context.js';
import { McpSessionAuthorizationsHost, McpSessionPanel, useMcpSessionTools } from '../mcp/mcp-session-tools.js';
import { DailyReferenceLabels, useDailyReferencePicker } from './daily-reference-picker.js';
import type { CoordinatorProject } from './coordinator-project.js';
import { useCoordinatorProjectPicker } from './coordinator-project-picker.js';
import { ComposerAddMenu } from './composer-add-menu.js';
import { ComposerCapabilitiesMenu, type ComposerCapabilitySection } from './composer-capabilities-menu.js';
import { useSkillPicker } from '../skills/skill-picker.js';
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  CircleCheck,
  ChevronRight,
  ChevronUp,
  CircleAlert,
  CircleStop,
  Eye,
  FileText,
  Layers,
  Layers3,
  LoaderCircle,
  Play,
  Plus,
  Quote,
  RefreshCw,
  RotateCw,
  ShieldAlert,
  Square,
  Wrench,
  X,
} from 'lucide-react';
import { Fragment, createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MultivacIcon } from '../../components/multivac-icon.js';
import { captureFocusReturn, restoreFocusReturn, type FocusReturn } from '../../components/focus-return.js';
import {
  ASSISTANT_QUOTE_MAX_UTF8_BYTES,
  assistantQuoteWithinLimit,
  type AssistantQuote,
  type SessionFileReference,
} from '@multivac/contracts';
import { GLOBAL_ASSISTANT_SESSION_ID } from '@multivac/contracts';
import { useAssistantSession, type AssistantSession, type RunFeedback } from './assistant-session.js';
import { SessionModelContext } from './session-model.js';
import { MarkdownBody } from './markdown-body';
import { ImageDraftPreview } from './image-input.js';
import { ImageGallery, ImagePreview, type ImageSelection, type ImageSource } from './image-gallery.js';
import { isToolImageMessage, toolImageGroup } from './tool-image-timeline.js';
import { imageContentUrl } from '@multivac/contracts';
import {
  QUOTE_TOOLBAR_WIDTH_PX,
  captureQuoteSelection,
  type QuoteSelectionCandidate,
} from './message-quote';
import { ModelSelector } from './model-selector';
import { WorkSessionAgentPanel, WorkSessionAgentPicker, type AgentPickerRequest } from './work-session-agent-picker.js';
import { ExecutorLabel } from './executor-label.js';
import { messageBelongsToCommand, messageExecutor } from './message-executor.js';
import { useRemoteConversation } from './remote-context.js';
import { ToolExecutionGroup, type ToolLink } from './tool-execution';
import type { AssistantGroupedTimelineItem } from './tool-executions.js';
import type { VisibleAssistantMessage } from './streaming-messages.js';
import { ToolReceipts } from './tool-receipt.js';
import { AuthorizationCard } from './authorization-card.js';
import type { MultivacFocus } from './multivac-focus.js';
import { useCurrentView } from './current-view.js';
import { humanVisibleAuthorization, underReview } from './tool-authorizations.js';
import { ProposalCard } from '../proposals/proposal-card.js';
import { SessionTaskRequests } from '../tasks/task-request-card.js';
import { useTaskRequests } from '../tasks/task-requests-provider.js';
import { SESSION_REQUEST_KINDS, TaskRequestReply, TaskSessionNotice, TaskSystemCommand, formatTimelineTime, placeRequestReplies } from '../tasks/task-session-timeline.js';
import { useProposals } from '../proposals/proposals-provider.js';
import { BookReferenceLink, useQuoteLocation, type MessageQuote } from './object-links.js';
import { useShowMobileTaskPrompts } from '../../app/mobile-preferences.js';

/** 距底部多少像素以内视为“贴近底部”，此时新内容会继续跟随。 */
const FOLLOW_THRESHOLD_PX = 24;
export const ConversationOrderContext = createContext<string | null>(null);

type FollowMode = 'bottom' | 'turn' | 'capped' | 'paused';

function readingLimit(container: HTMLElement): number {
  const reply = container.querySelector<HTMLElement>('[data-reading-anchor="reply"] .markdown-body');
  if (!reply) return Infinity;
  const question = container.querySelector<HTMLElement>('[data-reading-anchor="question"] .chat-content > p');
  let anchor = reply;
  if (question) {
    const style = getComputedStyle(question);
    const height = question.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    if (height <= parseFloat(style.lineHeight) * 3 + 1) anchor = question;
  }
  // 提问回显带位移动画，按布局位置测量，避免把动画中的临时位移计入上限。
  // 实际滚动的是 ScrollArea 的内层视口，它未必是定位祖先。两端都换算到同一个坐标系。
  const layoutTop = (element: HTMLElement) => {
    let top = 0;
    for (let node: HTMLElement | null = element; node; node = node.offsetParent as HTMLElement | null) {
      top += node.offsetTop + (node.offsetParent?.clientTop ?? 0);
    }
    return top;
  };
  return layoutTop(anchor) - layoutTop(container) - container.clientTop;
}

/** 展开的输入区里仍显示状态条的运行阶段：等授权、重试、压缩上下文、结果待核对、已取消。 */
const ATTENTION_PHASES = new Set<RunFeedback['phase']>(['authorization', 'retry', 'compaction', 'unknown', 'cancelled']);
/** “处理完成”状态条的停留时长；之后淡出收起，失败与取消仍保持可见。 */
const RUN_SUCCESS_VISIBLE_MS = 6000;

/** 关闭的执行过程仍保留历史条目；先展开，再读取原图的布局坐标。 */
function revealReadingEntry(container: HTMLElement, entryId: string): HTMLElement | null {
  const entry = container.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(entryId)}"]`);
  for (let parent = entry?.parentElement; parent && parent !== container; parent = parent.parentElement) {
    if (parent instanceof HTMLDetailsElement) parent.open = true;
  }
  return entry;
}

/** 运行反馈映射为轨迹状态；轨迹只据此区分运行中与已结束，结果文案由状态条陈述。 */
function runTraceStatus(feedback: RunFeedback, active: boolean) {
  if (active) return 'running' as const;
  if (feedback.phase === 'succeeded' || feedback.phase === 'failed' || feedback.phase === 'cancelled') {
    return feedback.phase;
  }
  return 'unknown' as const;
}

interface AssistantViewProps {
  /** 呈现的会话；缺省为全局 Multivac 会话。 */
  sessionId?: string;
  /** 仅普通工作会话的宿主显式开放，默认关闭。 */
  allowAgentSelection?: boolean;
  /** 普通工作会话由宿主开放语音输入。 */
  allowSpeechInput?: boolean;
  active?: boolean;
  /**
   * 呈现形态。首页（page）与工作区会话面板（panel）是各自会话的主呈现实例，
   * 写入并恢复阅读锚点；侧栏（sidebar）只读锚点，从最新消息开始阅读。
   */
  variant?: 'page' | 'panel' | 'sidebar';
  /** 面板成为当前会话时是否把焦点交给输入区；首页总是如此，侧栏只恢复用户操作过的焦点。 */
  focusOnActivate?: boolean;
  mobileTaskPrompts?: boolean;
  /**
   * 输入区收成一行入口（工作区并排时的非当前会话）。有未发送草稿或引用时仍保持展开，
   * 避免藏起用户写了一半的内容。
   */
  collapseComposer?: boolean;
  /** 折叠入口的可访问名称中使用的会话名。 */
  composerLabel?: string;
  /** 工作区并排模式下的窄栏点击展开协作现场时，先放大会话到聚焦视图。 */
  onExpandSession?: () => void;
  /**
   * 任务会话所属任务：任务会话只由任务系统推进，user 消息呈现为任务系统命令，
   * 用户回应按决定时间插入对话，输入区换成说明。
   */
  taskId?: string | null;
  /**
   * 当前正在看的对象（Multivac 侧栏：工作区的焦点会话或项目页选中的对象）。
   * 输入区提示它，发送时作为上下文引用交给 Multivac，由服务端核对后以用户数据形式交给模型。
   */
  context?: MultivacFocus | null;
  /**
   * 把选中内容连同来源会话交给 Multivac（工作区会话面板）。提供时选中工具条出现
   * “交给 Multivac”，当前会话保持原样。
   */
  onHandToMultivac?: (quote: AssistantQuote) => void;
  /** 基于选中内容深入一层（工作区会话面板）。提供时选中工具条出现“深入一层”。 */
  onDrillDown?: (quote: AssistantQuote) => void;
  onOpenFileReference?: (reference: SessionFileReference) => void;
  /** 交给本实例的引用（Multivac 侧栏）：写入输入区并聚焦；id 变化即表示一次新的交接。 */
  incomingQuote?: { id: number; quote: AssistantQuote } | null;
  /** 交接已写入输入区；外层据此清除，避免重新挂载时再次写入。 */
  onIncomingQuoteHandled?: () => void;
  /** 请求把焦点交给输入区（Multivac 侧栏被明确叫出时）；从 1 起递增，每个新值是一次新的请求。 */
  focusRequest?: number;
  /** 事项交接时把光标放在可编辑的草稿末尾。 */
  draftCursorAtEnd?: boolean;
  projectId?: string | null;
  onManageModels?: () => void;
}

const MOBILE_TASK_PROMPTS = [
  ['新建任务', '请为以下目标准备一张创建任务确认卡，让我先核对任务名称和目标：'],
  ['启动任务', '请查询最新状态并启动这项任务：'],
  ['进行中的任务', '请列出进行中的任务，告诉我各自的名称和当前状态。'],
] as const;

function rootClassName(variant: NonNullable<AssistantViewProps['variant']>): string {
  // 不附加裸 `.sidebar` 类名，避免与 pdfjs-dist/web/pdf_viewer.css 的全局 `.sidebar` 样式冲突。
  if (variant === 'sidebar') return 'assistant-page multivac-panel';
  if (variant === 'panel') return 'assistant-page conversation-body';
  return 'assistant-page';
}

function LoadingState() {
  return (
    <section className="assistant-state" aria-live="polite">
      <LoaderCircle className="spin loading-reveal" aria-hidden="true" />
      <h1 className="loading-reveal">正在恢复会话</h1>
      <p className="loading-reveal">正在读取上次的对话进度和页面状态。</p>
    </section>
  );
}

/**
 * 会话的一个呈现实例。
 *
 * 按 sessionId 取得共享的会话状态并在挂载期间保持该会话打开；
 * 模型选择器通过上下文读取同一会话的选模状态。
 */
export function AssistantView({ sessionId = GLOBAL_ASSISTANT_SESSION_ID, ...props }: AssistantViewProps) {
  const entry = useAssistantSession(sessionId);
  // 本机界面的全局与工作会话发送时都带上当前视图，供查询工具确认对象；快照不授予工具权限。
  const readCurrentView = useCurrentView();
  // 工作区只在一次渲染中给出焦点请求；会话状态尚未发布时先留住，否则新会话的草稿光标会停在开头。
  const waitingFocus = useRef<Pick<AssistantViewProps, 'focusRequest' | 'draftCursorAtEnd'> | null>(null);
  const { focusRequest, draftCursorAtEnd } = props;
  const ready = Boolean(entry);
  useLayoutEffect(() => {
    // 子视图的 effect 先执行，状态就绪时请求已经交出，不再保留。
    if (ready) waitingFocus.current = null;
    else if (focusRequest) waitingFocus.current = { focusRequest, ...(draftCursorAtEnd ? { draftCursorAtEnd } : {}) };
  }, [ready, focusRequest, draftCursorAtEnd]);
  if (!entry) {
    // 会话控制器首次创建时尚未发布状态，先占位为恢复中。
    return !props.variant || props.variant === 'page'
      ? <main className="assistant-page"><LoadingState /></main>
      : <div className={rootClassName(props.variant)}><LoadingState /></div>;
  }
  return (
    <SessionModelContext.Provider value={entry.model}>
      <AssistantSessionView
        session={entry.session}
        sessionContext={entry.context}
        coordinatorProject={entry.coordinatorProject}
        readCurrentView={readCurrentView}
        {...props}
        {...(focusRequest ? {} : waitingFocus.current)}
      />
    </SessionModelContext.Provider>
  );
}

/**
 * 会话状态与网络交互都在共享的会话控制器中；这里只处理呈现相关的界面状态：
 * 滚动与跟随、阅读位置恢复、选区引用工具条和焦点。
 */
function AssistantSessionView({
  session, active = true, variant = 'page', focusOnActivate = variant === 'page',
  mobileTaskPrompts = false, collapseComposer = false, composerLabel = 'Multivac', context = null, allowAgentSelection = false, allowSpeechInput = false, taskId = null,
  onHandToMultivac, onDrillDown, onExpandSession, onOpenFileReference, incomingQuote = null, onIncomingQuoteHandled, focusRequest, draftCursorAtEnd = false, projectId = null, onManageModels,
  readCurrentView, sessionContext, coordinatorProject,
}: Omit<AssistantViewProps, 'sessionId'> & {
  session: AssistantSession;
  sessionContext: SessionContext;
  coordinatorProject: CoordinatorProject | undefined;
  /** 读取本窗口当前视图（只有全局 Multivac 提供）；发送时读取一次，随消息带上。 */
  readCurrentView: ReturnType<typeof useCurrentView>;
}) {
  const {
    status, pageState, runFeedback, runActive, runBusy, submitting, cancelling,
    sendError, saveFeedback, canSubmit, canQueue, canRetryUnknown,
    displayMessages, messages, timeline, visibleReplyCommands, echoId,
    hasMore, loadingEarlier, historyError, model: modelState,
  } = session;
  const remote = useRemoteConversation();
  const showMobileTaskPrompts = useShowMobileTaskPrompts();
  const { requests: taskRequests } = useTaskRequests();
  const taskReplies = taskId
    ? placeRequestReplies(timeline, taskRequests.filter((request) => request.sessionId === session.sessionId && SESSION_REQUEST_KINDS.includes(request.kind)), hasMore)
    : null;
  // 首条任务系统命令与各轮次序号只在已读到会话开头时才能确定。
  const firstTaskCommand = taskId && !hasMore ? timeline.find((item) => item.kind === 'message' && item.message.role === 'user') : undefined;
  const taskCommandRounds = taskId && !hasMore ? (() => {
    const rounds = new Map<string, number>();
    let count = 0;
    for (const item of timeline) {
      if (item.kind === 'message' && !isToolImageMessage(item.message) && item.message.role === 'user') {
        count += 1;
        rounds.set(item.message.id, count);
      }
    }
    return rounds;
  })() : null;
  // 任务系统指令紧邻本轮运行轨迹时合并为同一条“第 N 轮 · 用时/状态”入口，并按分钟对相邻重复时间去重。
  const mergedTaskCommands = new Set<number>();
  const pairedTaskCommands = new Map<number, { text: string; label: string; first: boolean; time: string }>();
  const taskStandaloneTimes = new Map<number, string>();
  const taskReplyTimes = new Map<string, string>();
  if (taskId) {
    let lastTime = '';
    const claimTime = (iso: string | undefined): string => {
      const formatted = formatTimelineTime(iso);
      if (!formatted || formatted === lastTime) return '';
      lastTime = formatted;
      return formatted;
    };
    for (let i = 0; i < timeline.length; i += 1) {
      for (const request of taskReplies?.before.get(i) ?? []) {
        taskReplyTimes.set(request.requestId, claimTime(request.updatedAt));
      }
      const current = timeline[i]!;
      const next = timeline[i + 1];
      if (current.kind === 'message' && !isToolImageMessage(current.message) && current.message.role === 'user') {
        if (next?.kind === 'trace' && !taskReplies?.before.has(i + 1)) {
          const round = taskCommandRounds?.get(current.message.id);
          const first = current === firstTaskCommand;
          mergedTaskCommands.add(i);
          pairedTaskCommands.set(i + 1, {
            text: current.message.text,
            label: round !== undefined ? `第 ${round} 轮` : (first ? '开始执行' : '继续执行'),
            first,
            time: claimTime(current.message.createdAt ?? next.trace?.startedAt ?? undefined),
          });
        } else {
          taskStandaloneTimes.set(i, claimTime(current.message.createdAt));
        }
      }
    }
    for (const request of taskReplies?.tail ?? []) {
      taskReplyTimes.set(request.requestId, claimTime(request.updatedAt));
    }
  }
  const writesAnchor = variant !== 'sidebar';
  // 对话内的确认卡只属于全局 Multivac（首页与侧栏共用同一份提议）。
  const isCoordinator = session.sessionId === GLOBAL_ASSISTANT_SESSION_ID;
  const collaborative = variant === 'panel' && !remote && !isCoordinator;
  const taskDetail = useTaskRunDetail(active && collaborative ? taskId : null, session.sessionId);
  const subagents = useSubagents({ parentSessionId: session.sessionId, active: active && !remote, limit: 100, history: collaborative || isCoordinator });
  const children = remote ? [] : subagents.page?.items ?? [];
  const delegation = collaborative && children.length ? collaboration(children, timeline, session.commandAnchors, taskId ? 'task' : 'work') : null;
  const subagentItems = subagents.page?.items;
  const round = useMemo(() => {
    if (!collaborative || !subagentItems) return null;
    return taskId ? selectTaskRound(subagentItems, taskId, session.sessionId, taskDetail)
      : selectRound(subagentItems, session.activeCommandId, session.runTraces);
  }, [collaborative, subagentItems, taskId, session.sessionId, taskDetail, session.activeCommandId, session.runTraces]);
  const [openedSubagent, setOpenedSubagent] = useState<string | null>(null);
  const hasRunningSubagent = children.some(child => child.status === 'running' && !child.stopConfirmed);
  const [subagentNow, setSubagentNow] = useState(Date.now);
  useEffect(() => {
    if (!hasRunningSubagent) return;
    setSubagentNow(Date.now());
    const timer = window.setInterval(() => setSubagentNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasRunningSubagent]);
  const mainStatus = cancelling ? '停止中' : runFeedback.phase === 'authorization' ? '等待授权'
    : runFeedback.phase === 'retry' ? '重试中' : runFeedback.phase === 'compaction' ? '压缩中'
    : runFeedback.phase === 'unknown' ? '待核对' : '执行中';
  // 子智能体委派统一并入 RunTrace 纵线，点击打开对应只读子智能体会话。
  const subagentLinks = new Map<string, ToolLink>(children.map(child => [
    child.parentToolCallId,
    subagentToolLink(child, subagentNow, () => setOpenedSubagent(child.id)),
  ]));
  const openedSubagentItem = children.find(child => child.id === openedSubagent);
  const proposalState = useProposals(isCoordinator);
  const proposals = isCoordinator ? proposalState.proposals ?? [] : [];
  const panelMenuId = useId();
  // 选中工具条的宽度随按钮数量变化，用于把工具条夹在视口内。
  const toolbarWidthRef = useRef(QUOTE_TOOLBAR_WIDTH_PX);
  toolbarWidthRef.current = QUOTE_TOOLBAR_WIDTH_PX + (onHandToMultivac ? 112 : 0) + (onDrillDown ? 96 : 0);
  const [quoteSelection, setQuoteSelection] = useState<QuoteSelectionCandidate | null>(null);
  const [quoteError, setQuoteError] = useState('');
  const quoteNavigation = useQuoteLocation();
  const [quoteTarget, setQuoteTarget] = useState<MessageQuote | null>(null);
  const [quoteLocationError, setQuoteLocationError] = useState('');
  const assistantRootRef = useRef<HTMLElement & HTMLDivElement>(null);
  const collaborationBar = round ? <CollaborationBar key={roundKey(session.sessionId, round)}
    sessionId={session.sessionId} round={round}
    root={assistantRootRef}
    onExpandSession={onExpandSession}
    open={setOpenedSubagent} mainStatus={mainStatus} /> : null;
  const scrollRef = useRef<HTMLDivElement>(null);
  const streamRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const [agentPickerRequest, setAgentPickerRequest] = useState<AgentPickerRequest | null>(null);
  const [agentMentionTarget, setAgentMentionTarget] = useState<HTMLDivElement | null>(null);
  // 本地回显变为持久化消息时行组件会重建，预览的图片与页码由当前会话持有。
  const [preview, setPreview] = useState<ImageSelection | null>(null);
  useLayoutEffect(() => { setPreview(null); }, [active, session.sessionId]);
  const [capabilitiesOpen, setCapabilitiesOpen] = useState(false);
  const [capabilitiesFilter, setCapabilitiesFilter] = useState('');
  const [speechError, setSpeechError] = useState('');
  const lastFocusRef = useRef<FocusReturn | null>(null);
  const activeRef = useRef(active);
  const mountedRef = useRef(false);
  // 记录已完成阅读位置恢复的加载批次；控制器重新加载后需要再恢复一次。
  const restoredGenerationRef = useRef<number | null>(null);
  const prependRef = useRef<{
    generation: number;
    height: number;
    top: number;
  } | null>(null);
  const conversationOrder = useContext(ConversationOrderContext);
  const followMode = useRef<FollowMode>('paused');
  const [showJump, setShowJump] = useState(false);
  const lastScrollTopRef = useRef(0);
  const scrollFrameRef = useRef<number | undefined>(undefined);
  const quoteDraggingRef = useRef(false);
  // 已停留够时长的成功反馈；反馈对象换新（下一轮运行）时自然失效。
  const [settledFeedback, setSettledFeedback] = useState<RunFeedback | null>(null);

  activeRef.current = active;

  useEffect(() => {
    setCapabilitiesOpen(false);
    setSpeechError('');
  }, [session.sessionId]);

  useEffect(() => {
    if (runFeedback.phase !== 'succeeded') return;
    const timer = window.setTimeout(() => setSettledFeedback(runFeedback), RUN_SUCCESS_VISIBLE_MS);
    return () => window.clearTimeout(timer);
  }, [runFeedback]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      window.cancelAnimationFrame(scrollFrameRef.current ?? 0);
    };
  }, []);

  const refreshQuoteSelection = useCallback((): void => {
    const container = scrollRef.current;
    if (!activeRef.current || !container) {
      setQuoteSelection(null);
      return;
    }
    setQuoteSelection(captureQuoteSelection(container, window.getSelection(), {
      width: window.innerWidth,
      height: window.innerHeight,
    }, toolbarWidthRef.current));
  }, []);

  useEffect(() => {
    if (status !== 'ready') return;
    const onSelectionChange = () => {
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
        setQuoteSelection(null);
        return;
      }
      // 拖拽期间不弹工具条；指针抬起后再定位，避免工具条跟着光标抖动。
      if (quoteDraggingRef.current) return;
      refreshQuoteSelection();
    };
    const onPointerUp = () => {
      if (!quoteDraggingRef.current) return;
      quoteDraggingRef.current = false;
      refreshQuoteSelection();
    };
    document.addEventListener('selectionchange', onSelectionChange);
    window.addEventListener('pointerup', onPointerUp);
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange);
      window.removeEventListener('pointerup', onPointerUp);
    };
  }, [refreshQuoteSelection, status]);

  // 离开工作面时不保留上一次的选区状态，回来后不会出现悬空工具条。
  useEffect(() => {
    if (active) return;
    quoteDraggingRef.current = false;
    setQuoteSelection(null);
    setQuoteError('');
  }, [active]);

  // 首页隐藏期间，其他呈现实例可能在顶部补进了更早历史，内容整体下移；
  // 重新可见时按首页自己的阅读锚点再恢复一次，阅读位置不被其他实例改写。
  const hiddenFirstMessageRef = useRef<string | null | undefined>(undefined);
  useLayoutEffect(() => {
    if (!writesAnchor) return;
    const firstMessage = displayMessages[0]?.id ?? null;
    if (!active) {
      if (hiddenFirstMessageRef.current === undefined) hiddenFirstMessageRef.current = firstMessage;
      return;
    }
    if (hiddenFirstMessageRef.current !== undefined && hiddenFirstMessageRef.current !== firstMessage) {
      restoredGenerationRef.current = null;
    }
    hiddenFirstMessageRef.current = undefined;
  }, [active, displayMessages, writesAnchor]);

  useLayoutEffect(() => {
    if (!active || status !== 'ready' || restoredGenerationRef.current === session.loadGeneration) return;
    const container = scrollRef.current;
    if (!container || container.getClientRects().length === 0) return;
    restoredGenerationRef.current = session.loadGeneration;
    prependRef.current = null;
    const anchor = writesAnchor && pageState.anchorEntryId
      ? revealReadingEntry(container, pageState.anchorEntryId)
      : null;
    if (anchor) {
      const offset = anchor.getBoundingClientRect().top - container.getBoundingClientRect().top;
      container.scrollTop += offset - pageState.anchorOffsetPx;
    } else {
      container.scrollTop = container.scrollHeight;
    }
    lastScrollTopRef.current = container.scrollTop;
    followMode.current = anchor ? 'paused' : 'bottom';
  }, [active, messages, pageState.anchorEntryId, pageState.anchorOffsetPx, session.loadGeneration, status,
    writesAnchor]);

  useLayoutEffect(() => {
    if (!active) return;
    const pending = prependRef.current;
    const container = scrollRef.current;
    if (
      !pending || pending.generation !== session.renderedHistoryGeneration ||
      !container || container.getClientRects().length === 0
    ) return;
    container.scrollTop = pending.top + container.scrollHeight - pending.height;
    lastScrollTopRef.current = container.scrollTop;
    prependRef.current = null;
  }, [active, messages, session.renderedHistoryGeneration]);

  const incomingLocation = quoteNavigation?.quoteLocation;
  useLayoutEffect(() => {
    if (!active || !writesAnchor || status !== 'ready' || incomingLocation?.sourceSessionId !== session.sessionId) return;
    setQuoteLocationError('');
    setQuoteTarget(incomingLocation);
    quoteNavigation?.clearQuoteLocation(incomingLocation);
  }, [active, incomingLocation, session.sessionId, status, writesAnchor]);

  useLayoutEffect(() => {
    const container = scrollRef.current;
    if (!quoteTarget || !active || status !== 'ready' || !container) return;
    const source = messages.find(message => message.runtimeEntryId === quoteTarget.sourceRuntimeEntryId &&
      message.runtimeSessionId === quoteTarget.sourceRuntimeSessionId);
    const entry = source && revealReadingEntry(container, source.runtimeEntryId);
    if (entry) {
      pauseLatestFollow();
      container.scrollTop += entry.getBoundingClientRect().top - container.getBoundingClientRect().top;
      lastScrollTopRef.current = container.scrollTop;
      captureAnchor();
      setQuoteTarget(null);
    } else if (!loadingEarlier) {
      if (!source && hasMore && !historyError && session.loadEarlier() !== null) return;
      setQuoteLocationError('当前会话无法定位这条引用。');
      setQuoteTarget(null);
    }
  }, [active, hasMore, historyError, loadingEarlier, messages, quoteTarget, status]);

  useLayoutEffect(() => {
    const container = scrollRef.current;
    const stream = streamRef.current;
    if (!active || status !== 'ready' || !container || !stream) return;
    // 并排重排时 React 会重新插入整棵子树，浏览器可能清零滚动位置，连栏号未变的中栏也会被移动。
    // 阅读中沿用该视图记录的位置；贴底和本轮跟随交给下方 follow 按新布局计算。
    if (conversationOrder && (followMode.current === 'paused' || followMode.current === 'capped')) {
      container.scrollTop = lastScrollTopRef.current;
    }
    // 思考、工具、确认卡、轨迹开合和输入区高度都会改变可滚动范围，不能只监听正文。
    const follow = () => {
      if (container.getClientRects().length === 0) return;
      const bottom = container.scrollHeight - container.clientHeight;
      if (followMode.current !== 'paused') {
        const limit = followMode.current === 'bottom' ? Infinity : readingLimit(container);
        // 已到阅读起点时，结束态摘要收紧不能把读者往上拉，也不要追随子像素取整造成的 1px 抖动。
        const hold = followMode.current === 'capped' && limit <= container.scrollTop + 1;
        const target = hold ? container.scrollTop : limit;
        container.scrollTop = Math.min(bottom, target);
        lastScrollTopRef.current = container.scrollTop;
        if (followMode.current !== 'bottom') {
          followMode.current = bottom > limit ? 'capped' : 'turn';
          // 到达上限后可能不再触发 scroll，正文转入持久历史时仍要更新阅读位置。
          captureAnchor();
        }
      }
      setShowJump(bottom - container.scrollTop > FOLLOW_THRESHOLD_PX);
    };
    const observer = new ResizeObserver(follow);
    observer.observe(container);
    observer.observe(stream);
    follow();
    return () => observer.disconnect();
  }, [active, status, conversationOrder]);

  const wasClaimingFocus = useRef(false);
  useLayoutEffect(() => {
    // 侧栏只是顺手打开的面板：用户没在其中操作过时不抢焦点，Esc 也能直接收起。
    // 工作区并排时只有当前会话接住焦点。
    const claimsFocus = active && (variant === 'sidebar' ? Boolean(lastFocusRef.current) : focusOnActivate);
    const activating = claimsFocus && !wasClaimingFocus.current;
    wasClaimingFocus.current = claimsFocus;
    if (!claimsFocus) return;
    // 恢复会话和加载模型都可能晚于用户的下一次操作。只在激活时从外部接手焦点，
    // 已打开的对话框及其触发按钮仍由用户控制。
    const focused = document.activeElement;
    if (focused && focused !== document.body && !assistantRootRef.current?.contains(focused)) {
      if (!activating || focused.closest('[role="dialog"], dialog[open], [aria-haspopup="dialog"][aria-expanded="true"]')) return;
    }
    const previous = lastFocusRef.current;
    if (previous && !previous.element.matches(':disabled') && restoreFocusReturn(previous)) return;
    const target = composerRef.current ?? scrollRef.current ?? assistantRootRef.current;
    target?.focus({ preventScroll: true });
  }, [active, focusOnActivate, status, modelState.loaded, variant]);

  // 激活并排会话时输入区展开，消息区随之变矮；下一帧恢复贴底并聚焦，
  // 同时避开本次点击的默认聚焦和消息区暂停跟随的指针事件。
  const wasCollapsedRef = useRef(false);
  const contextEnabled = !remote && !taskId && (isCoordinator || allowAgentSelection);
  // 本视图发起过 /compact 后才在输入区展示压缩结果，关闭后不再提示。
  const [compactNotice, setCompactNotice] = useState(false);
  const compactState = sessionContext.data?.state.compaction;
  const compactCommand: ComposerCommand = {
    name: 'compact',
    description: '压缩较早的上下文，聊天历史仍可查看',
    disabledReason: runBusy || submitting ? '会话运行中，暂不能压缩'
      : sessionContext.pending ? '压缩正在执行或等待核对'
        : compactState && !compactState.available ? compactState.reason ?? '当前会话不支持主动压缩'
          : !compactState || sessionContext.stale || sessionContext.reading ? '正在读取上下文状态' : null,
    run: () => { setCompactNotice(true); void sessionContext.compact(); },
  };
  const skillPicker = useSkillPicker(
    session.sessionId, pageState.draft, text => session.updateDraft(text),
    () => composerRef.current?.focus(), !remote, contextEnabled ? [compactCommand] : [],
  );
  const dailyPicker = useDailyReferencePicker(active && !remote && !isCoordinator && !taskId ? projectId : null, session, composerRef, skillPicker.text, skillPicker.draftForText);
  const projectPicker = useCoordinatorProjectPicker(coordinatorProject, active, runBusy || submitting || modelState.busy || Boolean(session.pendingSubmission?.unknown),
    composerRef, skillPicker.text, skillPicker.update);
  const [mcpAuthorizations, setMcpAuthorizations] = useState(false);
  useEffect(() => { setMcpAuthorizations(false); }, [active, session.sessionId]);
  const mcpTools = useMcpSessionTools(session.sessionId, !remote && (isCoordinator || allowAgentSelection));
  const closeCapabilities = useCallback(() => {
    setCapabilitiesOpen(false);
    setCapabilitiesFilter('');
    composerRef.current?.focus();
  }, []);
  useEffect(() => {
    if (!capabilitiesOpen) setCapabilitiesFilter('');
  }, [capabilitiesOpen]);
  const capabilitySections: ComposerCapabilitySection[] = [
    ...(allowAgentSelection && !isCoordinator && !remote ? [{
      id: 'agent' as const,
      label: '智能体',
      content: <WorkSessionAgentPanel session={session} filter={capabilitiesFilter} onClose={closeCapabilities} />,
    }] : []),
    ...(!remote ? [{
      id: 'skill' as const,
      label: 'Skill',
      content: skillPicker.renderEmbedded(closeCapabilities, capabilitiesFilter),
    }] : []),
    ...(mcpTools.summary.hasEntries ? [{
      id: 'mcp' as const,
      label: 'MCP',
      attention: mcpTools.summary.attention,
      content: <McpSessionPanel sessionId={session.sessionId} state={mcpTools}
        {...(isCoordinator && !remote ? { onAuthorizations: () => { closeCapabilities(); setMcpAuthorizations(true); } } : {})} />,
    }] : []),
  ];
  // 并排时所有可见面板都 active，只有非当前会话收到折叠请求，即使有草稿仍然展开。
  const currentConversation = active && !collapseComposer;
  const composerCollapsedNow = collapseComposer && !pageState.draft.trim() && !pageState.agentId && !pageState.quote && !pageState.dailyItems;
  useLayoutEffect(() => {
    const expanded = wasCollapsedRef.current && !composerCollapsedNow;
    wasCollapsedRef.current = composerCollapsedNow;
    if (!expanded || !active || !focusOnActivate) return;
    const origin = document.activeElement;
    const frame = window.requestAnimationFrame(() => {
      // 用户已明确把焦点交给别处（如叫出侧栏）时，不执行此前排队的输入区聚焦。
      const current = document.activeElement;
      if (current === origin || current === document.body || assistantRootRef.current?.contains(current)) composerRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [active, composerCollapsedNow, focusOnActivate]);

  // 交给本实例的引用：写入输入区并把焦点交给输入框，与“引用”按钮的效果一致。
  const incomingQuoteId = incomingQuote?.id;
  useEffect(() => {
    if (!incomingQuote || status !== 'ready') return;
    session.setQuote(incomingQuote.quote);
    // 外层随即清除交接（会触发本 effect 的清理），因此聚焦不随清理取消。
    window.requestAnimationFrame(() => composerRef.current?.focus());
    onIncomingQuoteHandled?.();
    // 只在出现新的交接时执行一次。
  }, [incomingQuoteId, status]);

  // 外层明确叫出本实例时把焦点交给输入区；会话仍在恢复时等就绪后再交，每次请求只处理一次。
  // 侧栏在首次叫出时才挂载，挂载时带着的请求同样要处理。
  const handledFocusRequestRef = useRef(0);
  const pendingFocusRef = useRef<{ id: number; cursorAtEnd: boolean } | null>(null);
  useLayoutEffect(() => {
    if (focusRequest && focusRequest !== handledFocusRequestRef.current) {
      pendingFocusRef.current = { id: focusRequest, cursorAtEnd: draftCursorAtEnd };
    }
    const request = pendingFocusRef.current;
    const composer = composerRef.current;
    if (!active) { pendingFocusRef.current = null; return; }
    if (!request || status !== 'ready' || !composer || composer.disabled) return;
    pendingFocusRef.current = null;
    handledFocusRequestRef.current = request.id;
    composer.focus({ preventScroll: true });
    if (request.cursorAtEnd) composer.setSelectionRange(composer.value.length, composer.value.length);
  }, [active, focusRequest, draftCursorAtEnd, status, modelState.loaded]);

  /**
   * 把当前选区（带上所属会话）交给外部动作：交给 Multivac 或深入一层。
   * 当前会话的输入区不变。
   */
  function forwardSelection(action: ((quote: AssistantQuote) => void) | undefined): void {
    const candidate = quoteSelection;
    if (!candidate || !action) return;
    if (!assistantQuoteWithinLimit(candidate.quote)) {
      setQuoteError(
        `选中内容超过 ${ASSISTANT_QUOTE_MAX_UTF8_BYTES / 1024} KB 引用上限，请缩小选区后重试。`,
      );
      return;
    }
    setQuoteError('');
    action(candidate.quote.sourceKind === 'book' ? candidate.quote : { ...candidate.quote, sourceSessionId: session.sessionId, sourceTitle: composerLabel });
    clearQuoteSelection();
  }

  function clearQuoteSelection(): void {
    window.getSelection()?.removeAllRanges();
    quoteDraggingRef.current = false;
    setQuoteSelection(null);
  }

  function quoteCurrentSelection(): void {
    const candidate = quoteSelection;
    if (!candidate) return;
    if (!assistantQuoteWithinLimit(candidate.quote)) {
      // 选区保留，用户可以直接缩小后再次点击；不静默截断已选内容。
      setQuoteError(
        `选中内容超过 ${ASSISTANT_QUOTE_MAX_UTF8_BYTES / 1024} KB 引用上限，请缩小选区后重试。`,
      );
      return;
    }
    setQuoteError('');
    session.setQuote(candidate.quote);
    clearQuoteSelection();
    window.requestAnimationFrame(() => composerRef.current?.focus());
  }

  function removeQuote(): void {
    setQuoteError('');
    if (!pageState.quote) return;
    session.removeQuote();
    composerRef.current?.focus();
  }

  /** 发送时一并带上的上下文引用与当前视图；排队的消息在排队这一刻冻结。 */
  function sendContext() {
    return {
      contextRefs: pageState.quote?.sourceKind === 'book' ? 'text' in pageState.quote.sourceBook ? [{ kind: 'book' as const, reference: pageState.quote.sourceBook }] : [] : context ? [context.ref] : [],
      view: readCurrentView?.() ?? null,
    };
  }

  function jumpToLatest(mode: 'turn' | 'bottom') {
    followMode.current = mode;
    prependRef.current = null;
    const container = scrollRef.current;
    if (!container) return;
    container.scrollTop = container.scrollHeight;
    lastScrollTopRef.current = container.scrollTop;
    setShowJump(false);
    captureAnchor();
  }

  const followHooks = {
    onStart: () => jumpToLatest('turn'),
    onRejected: pauseLatestFollow,
  };

  /**
   * 运行中发送按钮是停止，继续发送只走快捷键：回车排在输入框上方、本轮完成后发送；
   * ⌘/Ctrl+回车直接插入当前轮，收到成功回执后才清理输入区。
   */
  function submitDraft(immediately = false): Promise<void> {
    if (runActive && !canRetryUnknown) {
      if (!canQueue) return Promise.resolve();
      const context = sendContext();
      if (immediately) return session.steerDraft({ ...context, ...followHooks });
      session.queueDraft(context);
      return Promise.resolve();
    }
    return session.submitDraft({ ...sendContext(), ...followHooks });
  }

  function captureAnchor(): void {
    if (!writesAnchor || !activeRef.current || scrollFrameRef.current !== undefined) return;
    scrollFrameRef.current = window.requestAnimationFrame(() => {
      scrollFrameRef.current = undefined;
      if (!activeRef.current || !mountedRef.current) return;
      const container = scrollRef.current;
      if (!container || container.getClientRects().length === 0) return;
      // 跟随最新消息时保存“贴底”语义；内容或输入区增长不应反复改写阅读锚点。
      if (followMode.current === 'bottom' || followMode.current === 'turn') {
        session.setReadingAnchor(null, 0);
        return;
      }
      const containerTop = container.getBoundingClientRect().top;
      const persistedRows = [...container.querySelectorAll<HTMLElement>('[data-entry-id]')]
        .filter(element => !element.closest('details:not([open])'));
      const anchor = persistedRows.find((element) => element.getBoundingClientRect().bottom > containerTop + 1)
        ?? persistedRows.at(-1);
      session.setReadingAnchor(
        anchor?.dataset.entryId ?? null,
        anchor ? anchor.getBoundingClientRect().top - containerTop : 0,
      );
    });
  }

  function pauseLatestFollow(): void {
    followMode.current = 'paused';
  }

  function loadEarlier(): void {
    const container = scrollRef.current;
    const height = container?.scrollHeight ?? 0;
    const top = container?.scrollTop ?? 0;
    const generation = session.loadEarlier();
    if (generation !== null && container) prependRef.current = { generation, height, top };
  }

  function traceExecutor(item: Extract<AssistantGroupedTimelineItem, { kind: 'trace' }>) {
    return item.trace?.executor ?? (item.commandId ? session.executors[item.commandId] : undefined);
  }

  const questionIndex = timeline.findLastIndex(item => item.kind === 'message' && item.message.role === 'user');
  const replyIndex = timeline.findLastIndex(item => item.kind === 'message' && item.message.role === 'assistant' && !!item.message.text);
  // 每轮都有用时摘要，只有真实的执行过程才隔开提问与最终正文。
  const processIndex = timeline.findLastIndex(item => item.kind === 'trace' && !item.unanchored &&
    !!(item.tools.length || item.notes?.length || item.images?.length || item.trace?.entries.some(entry => entry.kind === 'thinking' || entry.kind === 'tool')));

  const titledCommands = new Set<string>();
  const traceTitles = timeline.map((item) => {
    if (item.kind === 'message' && item.message.role === 'user') titledCommands.clear();
    if (item.kind !== 'trace') return undefined;
    const executor = traceExecutor(item);
    if (!executor || !item.commandId) return executor;
    if (titledCommands.has(item.commandId)) return undefined;
    titledCommands.add(item.commandId);
    return executor;
  });

  const traceShowsAvatar = timeline.map((item, index) => {
    if (taskId || item.kind !== 'trace' || traceTitles[index]) return false;
    // 取消且无可展开内容的轨迹不会渲染，不能提前把头像归属转给它。
    const hasExtraLinks = Boolean(delegation?.after.get(index)?.length);
    const hasEntries = item.tools.length > 0 || (item.notes?.length ?? 0) > 0 || (item.images?.length ?? 0) > 0
      || hasExtraLinks || Boolean(item.trace?.entries.some(entry => entry.kind !== 'user'));
    if (item.trace?.status === 'cancelled' && !hasEntries) return false;
    // 如果紧邻在已有助手正文或轨迹之后（例如流式正文后的失败轨迹），不再重复头像。
    for (let position = index - 1; position >= 0; position -= 1) {
      const previous = timeline[position]!;
      if (previous.kind === 'trace') return false;
      if (isToolImageMessage(previous.message)) continue;
      return previous.message.role !== 'assistant';
    }
    return true;
  });

  /** 本条助手回复紧接在已承载头像的轨迹之后时隐藏重复头像，保持同一轮整体视觉。 */
  function followsTraceAvatar(index: number): boolean {
    const current = timeline[index];
    if (taskId || current?.kind !== 'message' || current.message.role !== 'assistant') return false;
    for (let position = index - 1; position >= 0 && !taskReplies?.before.has(position + 1); position -= 1) {
      const previous = timeline[position]!;
      if (previous.kind === 'trace') return Boolean(traceShowsAvatar[position]);
      if (isToolImageMessage(previous.message)) continue;
      return false;
    }
    return false;
  }

  /** 图集不参与发言人分组。只有身份匹配的轨迹才能替代正文的头像。 */
  function continuesSpeaker(index: number): boolean {
    const current = timeline[index];
    if (current?.kind !== 'message') return false;
    const message = current.message;
    for (let position = index - 1; position >= 0 && !taskReplies?.before.has(position + 1); position -= 1) {
      const previous = timeline[position]!;
      if (previous.kind === 'trace') {
        if (message.role === 'assistant' && previous.commandId && traceExecutor(previous) &&
            messageBelongsToCommand(message, previous.commandId, previous.trace, session.commandAnchors)) return true;
        continue;
      }
      if (isToolImageMessage(previous.message)) continue;
      if (position !== index - 1 || previous.message.role !== message.role) return false;
      if (message.role === 'user') return true;
      if (message.commandId && previous.message.commandId && message.commandId !== previous.message.commandId) return false;
      return messageExecutor(previous.message, session.runTraces, session.commandAnchors, session.executors)?.agentId ===
        messageExecutor(message, session.runTraces, session.commandAnchors, session.executors)?.agentId;
    }
    return false;
  }

  /** 使用历史消息的首张图片作为原阅读锚点，组内各条消息仍可单独定位。 */
  function toolImageSources(messages: readonly VisibleAssistantMessage[]): ImageSource[] {
    let position = 0;
    return messages.flatMap(message => (message.imageIds ?? []).map((id, member) => ({
      url: imageContentUrl(session.sessionId, id),
      alt: `图片 ${++position}`,
      ...(member === 0 && message.streamCursor === undefined ? { entryId: message.runtimeEntryId } : {}),
    })));
  }

  function renderToolImages(index: number) {
    const group = toolImageGroup(timeline, index, (position) => Boolean(taskReplies?.before.has(position)));
    const messages = group.flatMap((member) => {
      const entry = timeline[member];
      return entry?.kind === 'message' ? [entry.message] : [];
    });
    const first = messages[0];
    if (!first) return null;
    const sources = toolImageSources(messages);
    return <details className="run-trace tool-image-row" key={first.id}>
      <summary>
        <Wrench className="tool-image-icon" aria-hidden="true" />
        <span className="message-note">工具读取了 {sources.length} 张图片</span>
        <ChevronRight className="disclosure-chevron" aria-hidden="true" />
      </summary>
      <div className="run-trace-content">
        <ImageGallery onPreview={setPreview} sources={sources} />
      </div>
    </details>;
  }

  function quoteLocation(quote: AssistantQuote) {
    if (quote.sourceKind !== undefined && quote.sourceKind !== 'message') return null;
    const sourceSessionId = quote.sourceSessionId;
    const crossSession = sourceSessionId && sourceSessionId !== session.sessionId;
    if (crossSession && (!quoteNavigation || remote)) return null;
    return <Tooltip content="定位引用来源"><button className="quote-location" type="button" aria-label="定位引用来源" onClick={() => {
      setQuoteLocationError('');
      if (crossSession) {
        void quoteNavigation?.openQuoteLocation({ ...quote, sourceSessionId }).catch(() => setQuoteLocationError('无法打开来源会话。'));
      } else {
        setQuoteTarget(quote);
      }
    }}><ArrowUpRight aria-hidden="true" /></button></Tooltip>;
  }

  const RunIcon = runFeedback.phase === 'authorization'
    ? ShieldAlert
    : runFeedback.phase === 'tool'
    ? Wrench
    : runFeedback.phase === 'retry'
      ? RotateCw
      : runFeedback.phase === 'compaction'
        ? Layers3
        : runFeedback.phase === 'succeeded'
          ? CircleCheck
          : runFeedback.phase === 'failed'
            ? CircleAlert
            : runFeedback.phase === 'cancelled'
              ? CircleStop
              : runFeedback.phase === 'unknown'
                ? CircleAlert
              : LoaderCircle;

  const Root = variant === 'page' ? 'main' : 'div';
  /** 来自其他会话的引用显示来源会话名；同会话引用不显示。 */
  const quoteSourceTitle = (quote: AssistantQuote): string | null =>
    quote.sourceKind === 'book' ? `书籍「${quote.sourceTitle ?? quote.sourceBook.bookId}」` :
    quote.sourceKind === 'mcp' ? `${quote.sourceMcp.serviceName} · ${quote.sourceMcp.uri} · ${quote.sourceMcp.readAt}${quote.sourceMcp.truncated ? ' · 已截断快照' : ''}` :
    quote.sourceKind === 'file' ? `${quote.quoteKind === 'source' ? `${quote.sourceFile.root}/` : ''}${quote.sourceFile.path}${quote.sourceFile.line ? ` · 第 ${quote.sourceFile.line}${quote.sourceFile.endLine ? `-${quote.sourceFile.endLine}` : ''} 行` : quote.sourceFile.section ? ` · ${quote.sourceFile.section}` : ''}${quote.sourceSessionId !== session.sessionId ? ` · ${quote.sourceTitle ?? '来源会话'}` : ''}` :
    quote.sourceSessionId && quote.sourceSessionId !== session.sessionId ? quote.sourceTitle ?? null : null;
  const composerCollapsed = composerCollapsedNow;
  const hasDraftContent = Boolean(pageState.draft.trim()) || session.imageDraft.items.length > 0 || session.fileDraft.items.length > 0;
  // 运行失败已有所属轨迹时不重复展示同一错误；未进入运行的发送错误仍在内容区反馈。
  const failedTrace = session.runTraces.find(trace => trace.commandId === session.runFeedbackCommandId && trace.status === 'failed');
  // 取消（含授权等待超时）已由输入区状态条说明原因，内容区不再重复同一句话。
  const cancelledShown = runFeedback.phase === 'cancelled' && CANCELLED_SEND_ERRORS.has(sendError);
  const contentSendError = cancelledShown || runFeedback.phase === 'failed' && failedTrace &&
    (sendError === failedTrace.error?.message || sendError === runFeedback.failureReason || sendError === '消息处理失败，请重试。') ? '' : sendError;
  // 运行状态条：展开时位于输入区卡片顶部，折叠时跟在一行入口之后。
  // 例行进度（发送、受理、处理中、正在用工具、完成）已由会话末尾的轨迹与停止按钮的转圈表达，展开时不再占一行；
  // 只保留需要注意或解释为何在等的状态。输入区收起时没有发送/停止按钮，状态条仍是唯一入口，照常显示。
  const runStatusVisible = runFeedback.phase !== 'idle' && runFeedback.phase !== 'failed' && settledFeedback !== runFeedback &&
    (composerCollapsed || ATTENTION_PHASES.has(runFeedback.phase));
  const runStatusBar = runStatusVisible && (
    <div className={`run-status ${runFeedback.phase}`} role="status" aria-live="polite">
      {/* 等待授权不是执行中：图标不旋转。 */}
      <RunIcon className={runBusy && runFeedback.phase !== 'authorization' ? 'spin' : ''} aria-hidden="true" />
      <span>{runFeedback.message}</span>
      {/* 展开的输入区里停止按钮在发送按钮的位置；收起时没有发送按钮，停止留在状态条上。 */}
      {runActive && composerCollapsed && (
        <Tooltip content="取消当前处理" side="top">
          <button
            type="button"
            onClick={() => void session.cancelCurrentRun()}
            disabled={cancelling}
            aria-label="取消当前处理"
          >
            <CircleStop aria-hidden="true" />
            {cancelling ? '停止中' : '停止'}
          </button>
        </Tooltip>
      )}
    </div>
  );

  // 授权卡就地出现在所属那一轮的运行轨迹之后；所属轨迹不在当前窗口时，
  // 待授权的卡仍排在会话末尾，保证需要你处理的请求总能看到。
  // 按已记住的授权放行、审核模型批准或仍在审核中的记录没有卡片，依据只在工具行上注明。
  const authorizationsByCommand = new Map<string, typeof session.authorizations[number][]>();
  for (const request of session.authorizations) {
    if (!request.commandId || !humanVisibleAuthorization(request)) continue;
    authorizationsByCommand.set(request.commandId, [...(authorizationsByCommand.get(request.commandId) ?? []), request]);
  }
  const placedAuthorizationCommands = new Set<string>();
  const authorizationCard = (request: typeof session.authorizations[number]) => (
    <AuthorizationCard
      key={`authorization:${request.requestId}`}
      request={request}
      decision={session.authorizationDecisions[request.requestId]}
      onDecide={(decision) => void session.decideAuthorization(request.requestId, decision)}
    />
  );
  const authorizationCardsAfter = (commandId: string | null) => {
    if (!commandId || placedAuthorizationCommands.has(commandId)) return null;
    placedAuthorizationCommands.add(commandId);
    return authorizationsByCommand.get(commandId)?.map(authorizationCard) ?? null;
  };

  // 确认卡与授权卡同一定位方式：跟在提出它的那一轮的运行轨迹之后（授权卡之后）；所属的一轮不在当前窗口时，
  // 待确认的卡与本窗口见过待确认的卡（确认或取消后原地留作回执）排在会话末尾。
  const proposalsByCommand = new Map<string, typeof proposals[number][]>();
  for (const proposal of proposals) {
    if (!proposal.commandId) continue;
    proposalsByCommand.set(proposal.commandId, [...(proposalsByCommand.get(proposal.commandId) ?? []), proposal]);
  }
  const placedProposalCommands = new Set<string>();
  const proposalCard = (proposal: typeof proposals[number]) => (
    <ProposalCard
      key={`proposal:${proposal.proposalId}`}
      proposal={proposal}
      decision={proposalState.decisions[proposal.proposalId]}
      onDecide={(decision, options) => void proposalState.decide(proposal.proposalId, decision, options)}
    />
  );
  const proposalCardsAfter = (commandId: string | null) => {
    if (!commandId || placedProposalCommands.has(commandId)) return null;
    placedProposalCommands.add(commandId);
    return proposalsByCommand.get(commandId)?.map(proposalCard) ?? null;
  };

  return (
    <Root
      ref={assistantRootRef}
      className={rootClassName(variant)}
      tabIndex={-1}
      onFocusCapture={(event) => {
        const target = event.target;
        // 根节点只是加载期间的焦点落点，不作为用户操作过的位置记住。
        if (target instanceof HTMLElement && target !== event.currentTarget &&
            !target.hasAttribute('data-shell-navigation')) {
          lastFocusRef.current = captureFocusReturn(target);
        }
      }}
      onPointerDownCapture={() => {
        if (lastFocusRef.current) lastFocusRef.current.visible = false;
      }}
      onKeyDownCapture={(event) => {
        // 普通键盘操作沿用键盘提示；外壳快捷键只暂时切换面板，不改变原位置的焦点来源。
        if (lastFocusRef.current && !event.metaKey && !event.ctrlKey && !event.altKey && event.key !== 'Escape') {
          lastFocusRef.current.visible = captureFocusReturn(lastFocusRef.current.element)?.visible ?? false;
        }
      }}
    >
      {status === 'loading' && <LoadingState />}

      {status === 'error' && (
        <section className="assistant-state error-state" role="alert">
          <CircleAlert aria-hidden="true" />
          <h1>会话暂时不可用</h1>
          <p>{session.initialError}</p>
          <button type="button" onClick={session.reload}><RefreshCw aria-hidden="true" />重试</button>
        </section>
      )}

      {status === 'ready' && (
        <section className="assistant-conversation" aria-label="Multivac 会话">
          <ScrollArea
            className="message-scroll"
            viewportRef={scrollRef}
            viewportTabIndex={0}
            fade
            onScroll={(event) => {
              const container = event.currentTarget;
              const distance = container.scrollHeight - container.clientHeight - container.scrollTop;
              const atBottom = distance <= FOLLOW_THRESHOLD_PX;
              setShowJump(!atBottom);
              // 程序定位已同步记录 scrollTop，不能把迟到的滚动事件当成用户操作。
              if (container.scrollTop !== lastScrollTopRef.current) {
                if (container.scrollTop > lastScrollTopRef.current && atBottom) {
                  followMode.current = 'bottom';
                } else if (distance > 1) {
                  // 内容收紧时浏览器会把 scrollTop 压回新的底部，这不是用户上翻。
                  pauseLatestFollow();
                }
              }
              lastScrollTopRef.current = container.scrollTop;
              captureAnchor();
              // 工具条按视口定位；列表滚动后必须重新测量，否则会停在旧位置。
              refreshQuoteSelection();
            }}
            onWheel={(event) => { if (event.deltaY < 0) pauseLatestFollow(); }}
            onPointerDownCapture={() => {
              if (currentConversation) pauseLatestFollow();
              quoteDraggingRef.current = true;
            }}
            onTouchStart={() => {
              // 同一次触摸的 pointerdown 已按激活前的状态处理，不能在面板激活后再次暂停。
              if (currentConversation && !quoteDraggingRef.current) pauseLatestFollow();
            }}
            onKeyDown={(event) => {
              if (['ArrowUp', 'PageUp', 'Home'].includes(event.key)) pauseLatestFollow();
            }}
          >
            <div className={taskId ? 'message-stream task-timeline' : 'message-stream'} ref={streamRef}>
              {hasMore && (
                <div className="history-controls">
                  {historyError ? (
                    <div className="history-error" role="alert">
                      <CircleAlert aria-hidden="true" />
                      <div>
                        <strong>更早消息加载失败</strong>
                        <p>{historyError}</p>
                      </div>
                      <Tooltip content="重试加载更早消息">
                        <button
                          type="button"
                          onClick={loadEarlier}
                          aria-label="重试加载更早消息"
                        >
                          <RefreshCw aria-hidden="true" />
                          <span>重试</span>
                        </button>
                      </Tooltip>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="load-earlier"
                      onClick={loadEarlier}
                      disabled={loadingEarlier}
                    >
                      {loadingEarlier ? <LoaderCircle className="spin" aria-hidden="true" /> : <ChevronUp aria-hidden="true" />}
                      {loadingEarlier ? '正在加载' : '加载更早消息'}
                    </button>
                  )}
                </div>
              )}

              {displayMessages.length === 0 && session.toolExecutions.length === 0 && session.runTraces.length === 0 &&
                session.authorizations.length === 0 && !proposals.some((proposal) => proposal.status === 'pending') ? (
                <div className="empty-state">
                  <MultivacIcon aria-hidden="true" />
                  <h1>会话还没有消息</h1>
                  <p>{variant === 'panel'
                    ? '在下方输入，开始这个会话的工作。'
                    : 'Multivac 产生首条可见消息后，会在这里显示。'}</p>
                </div>
              ) : (
                <>
                  {timeline.flatMap((item, index) => [...(taskReplies?.before.get(index) ?? []).map((request) => <TaskRequestReply key={`request:${request.requestId}`} request={request} time={taskReplyTimes.get(request.requestId) ?? ''} />), mergedTaskCommands.has(index) ? null : item.kind === 'trace' ? (
                    <Fragment key={item.key}>
                      <ExecutorLabel executor={traceTitles[index] ?? null} />
                      <ToolExecutionGroup
                        records={item.tools}
                        showAvatar={Boolean(traceShowsAvatar[index])}
                        {...(delegation?.after.has(index) ? {
                          extraToolLinks: delegation.after.get(index)!
                            .map((child) => ({ toolCallId: child.parentToolCallId, link: subagentLinks.get(child.parentToolCallId)! }))
                            .filter((entry) => Boolean(entry.link)),
                        } : {})}
                        {...(item.images ? { images: toolImageSources(item.images) } : {})}
                        {...(item.unanchored ? { unanchored: true } : {})}
                        {...(item.notes ? { notes: item.notes } : {})}
                        {...(pairedTaskCommands.has(index) ? { taskCommand: pairedTaskCommands.get(index)! } : {})}
                        replyVisible={Boolean(item.superseded) || (item.replyFollows ??
                          (item.commandId !== null && visibleReplyCommands.has(item.commandId)))}
                        {...(item.trace ? { trace: item.trace } : {})}
                        toolLinks={subagentLinks}
                        {...(session.runFeedbackCommandId === item.commandId
                          ? { feedbackStatus: runTraceStatus(runFeedback, runBusy) }
                          : {})}
                      />
                      {!item.superseded && authorizationCardsAfter(item.commandId)}
                      {!item.superseded && proposalCardsAfter(item.commandId)}
                      {/* Multivac 直接执行的管理动作（新建、改名、归档、恢复会话）的回执：跟在这一轮之后，轨迹收起后仍可见。 */}
                      {isCoordinator && !remote && <ToolReceipts records={item.tools} />}
                    </Fragment>
                  ) : isToolImageMessage(item.message) ? renderToolImages(index) : taskId && item.message.role === 'user' ? (
                    <TaskSystemCommand key={item.message.id} message={item.message} first={item === firstTaskCommand} time={taskStandaloneTimes.get(index) ?? ''} {...(taskCommandRounds?.has(item.message.id) ? { round: taskCommandRounds.get(item.message.id)! } : {})} />
                  ) : (
                    <article
                      className={[
                        'chat-row',
                        item.message.role,
                        continuesSpeaker(index) && !taskReplies?.before.has(index) ? 'continued' : '',
                        followsTraceAvatar(index) ? 'after-trace' : '',
                        item.message.id === echoId ? 'pending' : '',
                      ].filter(Boolean).join(' ')}
                      data-reading-anchor={index === questionIndex && processIndex < questionIndex ? 'question'
                        : index === replyIndex && index > Math.max(questionIndex, processIndex) ? 'reply' : undefined}
                      data-entry-id={item.message.streamCursor === undefined ? item.message.runtimeEntryId : undefined}
                      key={item.message.id}
                    >
                      <span className="avatar" aria-hidden="true">
                        {item.message.role === 'assistant' ? <MultivacIcon /> : '你'}
                      </span>
                      <div className="chat-content">
                        <span className="message-author">{item.message.toolName ? `工具 · ${item.message.toolName}` : item.message.role === 'assistant' ? messageExecutor(item.message, session.runTraces, session.commandAnchors, session.executors)?.name ?? 'Multivac' : '你'}</span>
                        {item.message.dailyItems && <DailyReferenceLabels items={item.message.dailyItems} />}
                        {item.message.attachments && <MessageFiles files={item.message.attachments} sessionId={session.sessionId} />}
                        {item.message.imageIds?.length ? <ImageGallery onPreview={setPreview} sources={item.message.imageIds.map((id, index) => ({ url: imageContentUrl(session.sessionId, id), alt: `图片 ${index + 1}` }))} /> : null}
                        {item.message.skill && (
                          <span className="message-skill" title={`本条消息使用 Skill「${item.message.skill.label}」`}>
                            <Layers aria-hidden="true" />
                            Skill · {item.message.skill.label}
                          </span>
                        )}
                        {item.message.quote && (
                          <blockquote className="message-quote">
                            <Quote aria-hidden="true" />
                            <span>
                              {quoteSourceTitle(item.message.quote) && (
                                <cite>来自「{quoteSourceTitle(item.message.quote)}」</cite>
                              )}
                              {item.message.quote.sourceKind === 'file' && item.message.quote.quoteKind === 'source' ? '文件来源' : item.message.quote.text}{item.message.quote.sourceKind === 'book' && <BookReferenceLink reference={item.message.quote.sourceBook} />}
                              {quoteLocation(item.message.quote)}
                            </span>
                          </blockquote>
                        )}
                        {item.message.role === 'assistant'
                          ? <MarkdownBody text={item.message.text}
                            renderMermaid={item.message.streamCursor === undefined && !item.message.toolName}
                            imageSessionId={session.sessionId}
                            {...(item.message.imageReferences ? { imageReferences: item.message.imageReferences } : {})}
                            {...(onOpenFileReference && item.message.fileReferences ? { fileReferences: item.message.fileReferences, onOpenFileReference } : {})}
                            identity={JSON.stringify([item.message.runtimeSessionId, item.message.runtimeMessageId ?? item.message.id])}
                            {...(item.message.streamCursor === undefined && !item.message.toolName
                              ? {
                                  quoteSessionId: item.message.runtimeSessionId,
                                  quoteEntryId: item.message.runtimeEntryId,
                                  quoteRole: 'assistant' as const,
                                }
                              : {})} />
                          : item.message.text ? (
                            <p
                              {...(item.message.streamCursor === undefined
                                ? {
                                    'data-quote-session-id': item.message.runtimeSessionId,
                                    'data-quote-entry-id': item.message.runtimeEntryId,
                                    'data-quote-role': 'user',
                                  }
                                : {})}
                            >{item.message.text}</p>
                          ) : null}
                        {onOpenFileReference && item.message.fileReferences?.some((reference) => reference.startOffset === undefined && reference.kind !== 'image') && <div className="discussion-references">{item.message.fileReferences.filter((reference) => reference.startOffset === undefined && reference.kind !== 'image').map((reference) => <Tooltip key={reference.href} content={`${reference.root}/${reference.path}${reference.section ? ` · ${reference.section}` : ''}`}><button type="button" aria-label={`打开原文 ${reference.path}`} onClick={() => onOpenFileReference(reference)}><FileText /><span>{reference.path}{reference.line ? ` · 第 ${reference.line}${reference.endLine ? `-${reference.endLine}` : ''} 行` : reference.section ? ` · ${reference.section}` : ''}</span></button></Tooltip>)}</div>}
                        {/* 流式输出中的消息不提供复制，避免复制到半截内容。 */}
                        {item.message.text && item.message.streamCursor === undefined && <MessageActions text={item.message.text} createdAt={item.message.createdAt} />}
                      </div>
                    </article>
                  )])}
                  {quoteLocationError && <p role="alert">{quoteLocationError}</p>}
                  {openedSubagentItem && <SubagentSessionView item={openedSubagentItem} onClose={() => setOpenedSubagent(null)} />}
                  {taskReplies?.tail.map((request) => <TaskRequestReply key={`request:${request.requestId}`} request={request} time={taskReplyTimes.get(request.requestId) ?? ''} />)}
                  {session.authorizations
                    .filter((request) => request.status === 'pending' && !underReview(request) &&
                      !(request.commandId && placedAuthorizationCommands.has(request.commandId)))
                    .map(authorizationCard)}
                  {proposals
                    .filter((proposal) => (proposal.status === 'pending' || proposalState.seenPending.has(proposal.proposalId)) &&
                      !(proposal.commandId && placedProposalCommands.has(proposal.commandId)))
                    .map(proposalCard)}
                  {!remote && <SessionTaskRequests sessionId={session.sessionId} />}
                </>
              )}
              {contentSendError && (
                <div className="send-error" role="alert">
                  <CircleAlert aria-hidden="true" />
                  <span>{contentSendError}</span>
                  {!(isCoordinator && session.pendingSubmission?.unknown) && (pageState.draft.trim() || session.imageDraft.items.length > 0 || session.fileDraft.items.length > 0) && (
                    <button type="button" onClick={() => void submitDraft()} disabled={submitting}>
                      <RefreshCw aria-hidden="true" />
                      {canRetryUnknown ? session.pendingSubmission?.agentId ? '核对发送结果' : '按原命令重试' : '重试发送'}
                    </button>
                  )}
                </div>
              )}
            </div>
          </ScrollArea>

          {showJump && (
            <button type="button" className="jump-to-latest" onClick={() => jumpToLatest('bottom')}>
              <ArrowDown aria-hidden="true" />跳到末尾
            </button>
          )}
          {quoteSelection && (
            <div
              className="selection-toolbar"
              style={{ left: quoteSelection.left, top: quoteSelection.top }}
              role="toolbar"
              aria-label="选中内容操作"
              // 按下即失焦会先清空选区；阻止默认行为才能在点击时仍拿到选中文本。
              onMouseDown={(event) => event.preventDefault()}
            >
              <button type="button" onClick={quoteCurrentSelection}>
                <Quote aria-hidden="true" />
                引用
              </button>
              {onDrillDown && (
                <button type="button" onClick={() => forwardSelection(onDrillDown)}>
                  <Layers3 aria-hidden="true" />
                  深入一层
                </button>
              )}
              {onHandToMultivac && (
                <button type="button" onClick={() => forwardSelection(onHandToMultivac)}>
                  <MultivacIcon aria-hidden="true" />
                  交给 Multivac
                </button>
              )}
              <Tooltip content="关闭">
                <button
                  type="button"
                  className="selection-toolbar-close"
                  aria-label="关闭引用工具条"
                  onClick={clearQuoteSelection}
                >
                  <X aria-hidden="true" />
                </button>
              </Tooltip>
            </div>
          )}

          {taskId ? (
            <div className="assistant-composer-dock">
              {collaborationBar}
              <div className="assistant-composer task-readonly">
                {runStatusBar}
                <TaskSessionNotice />
              </div>
            </div>
          ) : composerCollapsed ? (
            <div className="assistant-composer-dock">
              {collaborationBar}
              <div className="assistant-composer collapsed">
                <button
                  type="button"
                  className="composer-collapsed-trigger"
                  aria-label={`在「${composerLabel}」中继续`}
                >
                  继续当前工作…
                </button>
                {runStatusBar}
              </div>
            </div>
          ) : (
            <div className="assistant-composer-dock">
              {collaborationBar}
              {mobileTaskPrompts && isCoordinator && showMobileTaskPrompts && !pageState.draft.trim() && (
                <div className="mobile-task-prompts" aria-label="任务提示语" role="group">
                  {MOBILE_TASK_PROMPTS.map(([label, prompt]) => (
                    <button
                      key={label}
                      type="button"
                      disabled={!modelState.loaded || submitting || Boolean(session.pendingSubmission?.unknown)}
                      onClick={() => { skillPicker.update(prompt); composerRef.current?.focus({ preventScroll: true }); }}
                    >
                      {label === '新建任务' && <Plus aria-hidden="true" />}
                      {label === '启动任务' && <Play aria-hidden="true" />}
                      {label}
                    </button>
                  ))}
                </div>
              )}
              <div className="assistant-composer"
              onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
              onDrop={event => { if (event.dataTransfer.files.length) { event.preventDefault(); if (isCoordinator) { if (!submitting && !session.pendingSubmission?.unknown) session.fileDraft.add(Array.from(event.dataTransfer.files)); } else session.imageDraft.add(Array.from(event.dataTransfer.files)); } }}>
              {runStatusBar}
              {session.queuedSubmissions.length > 0 && (
                <QueuedMessages
                  items={session.queuedSubmissions}
                  held={session.queueHeld}
                  running={runActive}
                  sendDisabled={submitting || Boolean(session.pendingSubmission?.unknown) || modelState.busy}
                  editDisabled={hasDraftContent}
                  onSend={(id) => void session.sendQueued(id, followHooks)}
                  onEdit={(id) => { if (session.editQueued(id)) composerRef.current?.focus(); }}
                  onRemove={(id) => session.removeQueued(id)}
                />
              )}
              {!pageState.quote && context && (
                <div className="composer-context" title={`正在看${context.label}`}>
                  <Eye aria-hidden="true" />
                  <span>正在看{context.label}，可以直接说“这个”</span>
                </div>
              )}
              {pageState.quote && (
                <div className="composer-quote">
                  <Quote aria-hidden="true" />
                  <div className="composer-quote-body">
                    <span className="sr-only">引用选中内容</span>
                    {quoteSourceTitle(pageState.quote) && (
                      <small className="quote-source">来自「{quoteSourceTitle(pageState.quote)}」</small>
                    )}
                    <p>{pageState.quote.sourceKind === 'file' && pageState.quote.quoteKind === 'source' ? '文件来源（发送时核对，不附加全文）' : pageState.quote.text}</p>
                    {pageState.quote.sourceKind === 'book' && <BookReferenceLink reference={pageState.quote.sourceBook} />}
                  </div>
                  <div className="composer-quote-actions">
                    {quoteLocation(pageState.quote)}
                    <Tooltip content="移除引用" side="top">
                      <button type="button" className="composer-quote-remove" aria-label="移除引用" onClick={removeQuote}>
                        <X aria-hidden="true" />
                      </button>
                    </Tooltip>
                  </div>
                </div>
              )}
              {quoteError && (
                <div className="send-error" role="alert">
                  <CircleAlert aria-hidden="true" />
                  <span>{quoteError}</span>
                </div>
              )}
              {skillPicker.view}
              {projectPicker.view}
              {dailyPicker.view}
              {allowAgentSelection && !isCoordinator && !remote && (
                <WorkSessionAgentPicker
                  session={session}
                  request={agentPickerRequest}
                  hideTrigger
                  mentionTarget={agentMentionTarget}
                  focusComposer={() => composerRef.current?.focus()}
                />
              )}
              {compactNotice && sessionContext.operation && <CompactFeedback operation={sessionContext.operation} onDismiss={() => setCompactNotice(false)} />}
              {(isCoordinator || allowAgentSelection && session.pendingSubmission?.agentId) && session.pendingSubmission?.unknown && (
                <div className="send-error" role="status">
                  <span>发送结果尚未确认。</span>
                  <button type="button" disabled={submitting || session.pendingSubmission.checking} onClick={() => void session.checkPendingSubmission()}>核对发送结果</button>
                  {!session.pendingSubmission.confirmed && (
                    <button type="button" disabled={submitting || session.pendingSubmission.checking || modelState.busy || !session.imageDraft.ready} onClick={() => void session.retryUnknownSubmission(isCoordinator ? readCurrentView?.() : null)}>按原命令重试</button>
                  )}
                </div>
              )}
              {isCoordinator && <FileDraftPreview draft={session.fileDraft} disabled={submitting || Boolean(session.pendingSubmission?.unknown)} />}
              <ImageDraftPreview draft={session.imageDraft} sessionId={session.sessionId} />
              {projectPicker.status}
              {dailyPicker.labels}
              <div className="composer-inline-input">
              {allowAgentSelection && !isCoordinator && !remote && <div className="composer-agent-slot" ref={setAgentMentionTarget} />}
              <textarea
                ref={composerRef}
                aria-label="Multivac 草稿"
                aria-busy={!modelState.loaded}
                disabled={!modelState.loaded}
                aria-invalid={saveFeedback.phase === 'error' || Boolean(quoteError)}
                value={skillPicker.text}
                {...dailyPicker.inputProps}
                {...projectPicker.inputProps}
                onChange={(event) => { projectPicker.onChange(event); dailyPicker.onChange(event); skillPicker.update(event.target.value); }}
                onBlur={() => {
                  if (projectPicker.inputProps['aria-controls']) projectPicker.dismiss();
                  if (dailyPicker.inputProps['aria-controls']) dailyPicker.dismiss();
                }}
                onPaste={event => {
                  const files = Array.from(event.clipboardData.files).filter(file => file.type.startsWith('image/'));
                  if (files.length) { event.preventDefault(); session.imageDraft.add(files); }
                }}
                onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
                onKeyDown={(event) => {
                  if (projectPicker.onKeyDown(event) || dailyPicker.onKeyDown(event) || skillPicker.onKeyDown(event)) return;
                  // 运行中在输入框按 Esc 停止当前处理；不再冒泡，避免外壳把同一次 Esc 当作收起侧栏或离开管理。
                  if (event.key === 'Escape' && runActive && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    event.stopPropagation();
                    void session.cancelCurrentRun();
                    return;
                  }
                  const textarea = event.currentTarget;
                  const offset = textarea.selectionStart;
                  // 光标在正文起点时，退格删除前面的智能体标签；不改动草稿正文。
                  if (allowAgentSelection && !runBusy && !submitting && pageState.agentId && event.key === 'Backspace' &&
                    !event.nativeEvent.isComposing && event.keyCode !== 229 && offset === 0 && textarea.selectionEnd === 0) {
                    event.preventDefault();
                    session.setAgentId(null);
                    return;
                  }
                  if (allowAgentSelection && !isCoordinator && !remote && !runBusy && !submitting && !pageState.agentId &&
                    event.key === '@' && !event.nativeEvent.isComposing && textarea.selectionStart === textarea.selectionEnd &&
                    (offset === 0 || /\s/u.test(pageState.draft[offset - 1] ?? ''))) {
                    event.preventDefault();
                    const draft = pageState.draft.slice(0, offset) + '@' + pageState.draft.slice(offset);
                    session.updateDraft(draft);
                    setAgentPickerRequest(current => ({ id: (current?.id ?? 0) + 1, draft, offset }));
                    return;
                  }
                  if (
                    event.key === 'Enter' && !event.shiftKey &&
                    !event.nativeEvent.isComposing && event.keyCode !== 229
                  ) {
                    event.preventDefault();
                    void submitDraft(event.metaKey || event.ctrlKey);
                  }
                }}
                placeholder={pageState.quote
                  ? '基于这段内容继续讨论…'
                  : runActive ? '回车排队，⌘/Ctrl+回车立即插入当前轮，Esc 停止…'
                    : variant === 'panel' ? '继续当前工作…' : '发送消息给 Multivac…'}
              />
              </div>
              {speechError && (
                <div className="save-error" role="alert">
                  <CircleAlert aria-hidden="true" />
                  <span>{speechError}</span>
                  <button type="button" aria-label="关闭语音提示" onClick={() => setSpeechError('')}>
                    <X aria-hidden="true" />
                  </button>
                </div>
              )}
              {saveFeedback.phase === 'error' && (
                <div className="save-error" role="alert">
                  <CircleAlert aria-hidden="true" />
                  <span>{saveFeedback.message}</span>
                  <button type="button" onClick={session.retrySave}>
                    <RefreshCw aria-hidden="true" />
                    重试保存
                  </button>
                </div>
              )}
              <div className="composer-bar">
                <div className="composer-meta">
                  <ComposerAddMenu
                    draft={session.imageDraft}
                    daily={dailyPicker.openMenu}
                    project={projectPicker.openMenu}
                    {...(isCoordinator ? { files: { disabled: submitting || Boolean(session.pendingSubmission?.unknown), add: session.fileDraft.add } } : {})}
                  />
                  <ComposerCapabilitiesMenu
                    open={capabilitiesOpen}
                    sections={capabilitySections}
                    filter={capabilitiesFilter}
                    attention={mcpTools.summary.attention}
                    onToggle={() => {
                      setCapabilitiesOpen(value => {
                        if (!value) skillPicker.dismiss();
                        return !value;
                      });
                    }}
                    onFilterChange={setCapabilitiesFilter}
                    onClose={closeCapabilities}
                  />
                  {projectPicker.chip}
                  {remote && !modelState.available && <span role="status">当前模型不可用，请在本机配置。</span>}
                </div>
                {/* 模型、上下文、语音与发送集中在右侧，左侧保留“+”材料入口与“能力”入口。 */}
                <div className="composer-submit-actions">
                  {!remote && <ModelSelector
                    active={active}
                    running={runBusy || submitting}
                    onManage={onManageModels}
                    context={contextEnabled ? sessionContext : undefined}
                    compact={variant !== 'page' || mobileTaskPrompts}
                    menuId={variant === 'page' ? 'assistant-model-menu'
                      : variant === 'sidebar' ? 'assistant-sidebar-model-menu' : `assistant-panel-model-menu-${panelMenuId}`}
                  />}
                  {active && !taskId && (isCoordinator || allowSpeechInput) && <SpeechInputButton key={session.sessionId}
                    disabled={status !== 'ready' || !modelState.loaded || submitting}
                    onErrorChange={setSpeechError}
                    onText={text => {
                      const input = composerRef.current;
                      if (!input || input.disabled) return;
                      const offset = input.selectionStart;
                      const before = input.value.slice(0, offset);
                      skillPicker.update(before + text + input.value.slice(offset));
                      requestAnimationFrame(() => {
                        if (composerRef.current !== input) return;
                        input.focus({ preventScroll: true });
                        input.setSelectionRange(offset + text.length, offset + text.length);
                      });
                    }} />}
                  {runActive && !canRetryUnknown ? (
                    <Tooltip content={cancelling ? '停止中' : '停止当前处理'} shortcut={cancelling ? undefined : 'Esc'} side="top">
                      <button type="button" className="composer-send-button stop" onClick={() => void session.cancelCurrentRun()}
                        disabled={cancelling} aria-label="取消当前处理" aria-keyshortcuts="Escape">
                        {cancelling ? <LoaderCircle className="spin" aria-hidden="true" /> : <Square aria-hidden="true" />}
                      </button>
                    </Tooltip>
                  ) : (
                    <Tooltip
                      content={!modelState.loaded ? '正在读取会话模型'
                        : modelState.busy ? '模型选择正在提交或对账，暂不能发送'
                        : !modelState.available && !pageState.agentId && !session.currentExecutor ? '当前会话模型不可用，请查看模型选择状态'
                        : canRetryUnknown ? session.pendingSubmission?.agentId ? '核对发送结果' : '按原命令重试' : '发送消息'}
                      side="top"
                    >
                      <button
                        type="button"
                        className="composer-send-button"
                        aria-label="发送消息"
                        disabled={!canSubmit}
                        onClick={() => void submitDraft()}
                      >
                        {submitting ? <LoaderCircle className="spin" aria-hidden="true" /> : mobileTaskPrompts ? <ArrowUp aria-hidden="true" /> : <ArrowRight aria-hidden="true" />}
                      </button>
                    </Tooltip>
                  )}
                </div>
              </div>
              </div>
            </div>
          )}
        </section>
      )}
      {active && isCoordinator && !remote && <McpSessionAuthorizationsHost sessionId={session.sessionId} open={mcpAuthorizations} onClose={() => setMcpAuthorizations(false)} />}
      {active && preview && <ImagePreview {...preview} close={() => setPreview(null)} />}
    </Root>
  );
}
