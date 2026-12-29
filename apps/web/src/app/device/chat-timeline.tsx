import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ChevronRight, LoaderCircle, Quote, Wrench } from 'lucide-react';
import {
  imageContentUrl, type AssistantCommandAnchor, type AssistantExecutor, type ToolAuthorizationRequest,
} from '@multivac/contracts';
import { ScrollArea } from '../../components/scroll-area.js';
import { MultivacIcon } from '../../components/multivac-icon.js';
import type { RunFeedback } from '../../features/assistant/command-feedback.js';
import { MessageFiles } from '../../features/assistant/file-input.js';
import { ImageGallery, type ImageSource } from '../../features/assistant/image-gallery.js';
import { MarkdownBody } from '../../features/assistant/markdown-body.js';
import { messageExecutor } from '../../features/assistant/message-executor.js';
import { RemoteTaskReferences } from '../../features/assistant/object-links.js';
import type { VisibleAssistantMessage } from '../../features/assistant/streaming-messages.js';
import { humanVisibleAuthorization } from '../../features/assistant/tool-authorizations.js';
import { ToolExecutionGroup } from '../../features/assistant/tool-execution.js';
import type { AssistantGroupedTimelineItem, RunTrace, ToolExecution } from '../../features/assistant/tool-executions.js';
import { isToolImageMessage, toolImageGroup } from '../../features/assistant/tool-image-timeline.js';
import { TaskSystemCommand } from '../../features/tasks/task-session-timeline.js';

/** 距底部不超过两行时视为停在最新位置。 */
const NEAR_BOTTOM_PX = 48;

/**
 * 停在底部时跟随新内容和键盘带来的高度变化；用户向上翻看后停止跟随。
 * oldestId 变化表示前面拼接了更早的消息，按加载前的位置补偿。
 */
export function useFollowLatest(active: boolean, oldestId: string | undefined) {
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const lastTop = useRef(0);
  const prepend = useRef<{ height: number; top: number } | null>(null);
  const [away, setAway] = useState(false);

  function toLatest() {
    following.current = true;
    prepend.current = null;
    setAway(false);
    const element = viewport.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
    lastTop.current = element.scrollTop;
  }

  function onScroll() {
    const element = viewport.current;
    // 页面隐藏时浏览器可能重置滚动位置，不当作用户操作。
    if (!element || !active || !element.clientHeight) return;
    const near = element.scrollHeight - element.clientHeight - element.scrollTop <= NEAR_BOTTOM_PX;
    if (near) following.current = true;
    else if (element.scrollTop < lastTop.current - 1) following.current = false;
    lastTop.current = element.scrollTop;
    setAway(!following.current);
  }

  useLayoutEffect(() => {
    const element = viewport.current;
    const before = prepend.current;
    if (!element || !before) return;
    prepend.current = null;
    element.scrollTop = element.scrollHeight - before.height + before.top;
    lastTop.current = element.scrollTop;
  }, [oldestId]);

  useEffect(() => {
    const element = viewport.current;
    if (!active || !element || !content.current) return;
    if (following.current) toLatest();
    else element.scrollTop = lastTop.current;

    const observer = new ResizeObserver(() => { if (following.current) toLatest(); });
    observer.observe(element);
    observer.observe(content.current);
    return () => observer.disconnect();
  }, [active]);

  return {
    viewport, content, away, onScroll, toLatest,
    /** 加载更早消息前记下当前位置，并停止跟随最新。 */
    keepPosition: () => {
      const element = viewport.current;
      if (!element) return;
      following.current = false;
      prepend.current = { height: element.scrollHeight, top: element.scrollTop };
    },
  };
}

export function ChatScroll({ follow, label, children }: {
  follow: ReturnType<typeof useFollowLatest>;
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="device-chat-body">
      <ScrollArea className="device-chat-scroll" aria-label={label} viewportRef={follow.viewport} onScroll={follow.onScroll}>
        <div className="device-chat-stream" ref={follow.content}>{children}</div>
      </ScrollArea>
      {follow.away && (
        <button type="button" className="device-chat-latest" onClick={follow.toLatest}>
          <ArrowDown aria-hidden="true" />回到最新
        </button>
      )}
    </div>
  );
}

export function EarlierMessages({ loading, error, onLoad }: { loading: boolean; error: string; onLoad: () => void }) {
  return (
    <div className="device-chat-earlier">
      {error && <p role="alert">{error}</p>}
      <button type="button" className="secondary-button" disabled={loading} onClick={onLoad}>
        {loading && <LoaderCircle className="spin" aria-hidden="true" />}
        {loading ? '正在加载' : error ? '重试加载更早消息' : '加载更早消息'}
      </button>
    </div>
  );
}

export function ChatSkeleton() {
  return (
    <div className="device-chat-skeleton" role="status">
      <span className="sr-only">正在读取会话</span>
      <i /><i /><i />
    </div>
  );
}

type FeedbackStatus = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';

/** 轨迹尚未到达时，用本机这一轮的反馈表示状态。 */
function feedbackStatus(phase: RunFeedback['phase']): FeedbackStatus {
  return phase === 'succeeded' || phase === 'failed' || phase === 'cancelled' || phase === 'unknown' ? phase
    : phase === 'idle' ? 'unknown' : 'running';
}

export interface ChatTimelineProps {
  sessionId: string;
  timeline: readonly AssistantGroupedTimelineItem[];
  toolExecutions: readonly ToolExecution[];
  runTraces: readonly RunTrace[];
  commandAnchors: readonly AssistantCommandAnchor[];
  executors: Readonly<Record<string, AssistantExecutor>>;
  visibleReplyCommands: ReadonlySet<string>;
  echoId?: string | null;
  feedback?: { commandId: string | null; phase: RunFeedback['phase'] };
  authorizations?: readonly ToolAuthorizationRequest[];
  renderAuthorization?: (request: ToolAuthorizationRequest) => ReactNode;
  /** 任务会话的用户消息是系统指令，收成轮次分隔线。 */
  task?: { complete: boolean };
}

/** 对话与任务过程共用的时间线，只呈现手机能读到的内容。 */
export function ChatTimeline({
  sessionId, timeline, toolExecutions, runTraces, commandAnchors, executors, visibleReplyCommands,
  echoId = null, feedback, authorizations = [], renderAuthorization, task,
}: ChatTimelineProps) {
  const cards = authorizations.filter(humanVisibleAuthorization);
  const placed = new Set<string>();
  const firstCommand = task?.complete ? timeline.find(item => item.kind === 'message' && item.message.role === 'user') : undefined;

  function cardsAfter(commandId: string | null) {
    if (!renderAuthorization || !commandId || placed.has(commandId)) return null;
    placed.add(commandId);
    return cards.filter(card => card.commandId === commandId).map(renderAuthorization);
  }

  function imageSources(messages: readonly VisibleAssistantMessage[]): ImageSource[] {
    return messages.flatMap(message => (message.imageIds ?? []).map(id => ({ id, message })))
      .map(({ id, message }, index) => ({
        url: imageContentUrl(sessionId, id), alt: `图片 ${index + 1}`,
        ...(message.streamCursor === undefined ? { entryId: message.runtimeEntryId } : {}),
      }));
  }

  function toolImages(index: number) {
    const messages = toolImageGroup(timeline, index, () => false).flatMap(position => {
      const item = timeline[position];
      return item?.kind === 'message' ? [item.message] : [];
    });
    if (!messages[0]) return null;
    const sources = imageSources(messages);
    return (
      <details className="run-trace tool-image-row" key={messages[0].id}>
        <summary>
          <Wrench className="tool-image-icon" aria-hidden="true" />
          <span className="message-note">工具读取了 {sources.length} 张图片</span>
          <ChevronRight className="disclosure-chevron" aria-hidden="true" />
        </summary>
        <div className="run-trace-content"><ImageGallery sources={sources} /></div>
      </details>
    );
  }

  const rows = timeline.map((item, index) => {
    if (item.kind === 'trace') return (
      <Fragment key={item.key}>
        <ToolExecutionGroup
          records={item.tools}
          replyVisible={Boolean(item.superseded) || (item.replyFollows
            ?? (item.commandId !== null && visibleReplyCommands.has(item.commandId)))}
          {...(item.trace ? { trace: item.trace } : {})}
          {...(item.notes ? { notes: item.notes } : {})}
          {...(item.images ? { images: imageSources(item.images) } : {})}
          {...(item.unanchored ? { unanchored: true } : {})}
          {...(feedback && feedback.commandId !== null && feedback.commandId === item.commandId
            ? { feedbackStatus: feedbackStatus(feedback.phase) } : {})}
        />
        {!item.superseded && cardsAfter(item.commandId)}
      </Fragment>
    );

    const { message } = item;
    if (isToolImageMessage(message)) return toolImages(index);
    if (task && message.role === 'user') return <TaskSystemCommand key={message.id} message={message} first={item === firstCommand} />;

    const author = message.toolName ? `工具 · ${message.toolName}` : message.role === 'user' ? '你'
      : messageExecutor(message, runTraces, commandAnchors, executors)?.name ?? 'Multivac';
    return (
      <article key={message.id} className={`chat-row ${message.role}${message.id === echoId ? ' pending' : ''}`}>
        <span className="avatar" aria-hidden="true">{message.role === 'assistant' ? <MultivacIcon /> : '你'}</span>
        <div className="chat-content">
          <span className="message-author">{author}</span>
          {message.attachments && <MessageFiles files={message.attachments} sessionId={sessionId} />}
          {message.imageIds?.length ? <ImageGallery sources={imageSources([message])} /> : null}
          {message.quote && (
            <blockquote className="message-quote">
              <Quote aria-hidden="true" />
              <span>{message.quote.text || '文件来源'}</span>
            </blockquote>
          )}
          {message.text && (message.role === 'assistant' ? (
            <MarkdownBody
              text={message.text}
              identity={JSON.stringify([message.runtimeSessionId, message.runtimeMessageId ?? message.id])}
              renderMermaid={message.streamCursor === undefined && !message.toolName}
              imageSessionId={sessionId}
              {...(message.imageReferences ? { imageReferences: message.imageReferences } : {})}
            />
          ) : <p>{message.text}</p>)}
        </div>
      </article>
    );
  });

  // 所属轮次不在当前窗口时，待处理的授权仍要能看到。
  const unplaced = renderAuthorization
    ? cards.filter(card => card.status === 'pending' && !(card.commandId && placed.has(card.commandId))).map(renderAuthorization) : null;

  return <RemoteTaskReferences records={toolExecutions}>{rows}{unplaced}</RemoteTaskReferences>;
}
