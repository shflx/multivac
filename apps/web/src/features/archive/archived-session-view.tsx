import { Info } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { WorkspaceSession } from '@multivac/contracts';
import { MultivacIcon } from '../../components/multivac-icon.js';
import { ScrollArea } from '../../components/scroll-area.js';
import { getAssistantSessionPage } from '../../data/assistant-api.js';
import { MarkdownBody } from '../assistant/markdown-body.js';
import { messageExecutor } from '../assistant/message-executor.js';
import { ReadonlySessionDialog } from '../assistant/readonly-session-dialog.js';
import { applyEarlierPage, EMPTY_HISTORY, historyFromPage, type SessionHistory } from '../assistant/session-history.js';
import type { VisibleAssistantMessage } from '../assistant/streaming-messages.js';
import { ToolExecutionGroup } from '../assistant/tool-execution.js';
import { buildAssistantTimeline } from '../assistant/tool-executions.js';

type HistoryState =
  | { status: 'reading'; history: SessionHistory | null }
  | { status: 'failed'; history: SessionHistory | null; error: string }
  | { status: 'ready'; history: SessionHistory };

/** 已删除项目中会话的只读历史：能查看，不能继续对话。 */
export function ArchivedSessionView({ session, projectName, onClose }: {
  session: WorkspaceSession; projectName: string; onClose: () => void;
}) {
  return (
    <ReadonlySessionDialog
      label="归档会话历史"
      closeLabel="关闭会话历史"
      contentLabel="会话历史"
      header={<strong className="subagent-session-title" title={session.title}>{session.title} · {projectName}</strong>}
      notice={<><Info aria-hidden="true" />项目「{projectName}」已删除，这里只能查看历史。恢复项目和会话后可以继续对话。</>}
      onClose={onClose}
    >
      <HistoryStream key={session.sessionId} sessionId={session.sessionId} />
    </ReadonlySessionDialog>
  );
}

function HistoryStream({ sessionId }: { sessionId: string }) {
  const [state, setState] = useState<HistoryState>({ status: 'reading', history: null });
  const scrollRef = useRef<HTMLDivElement>(null);
  // 距内容末尾的距离：首次停在最新消息，补读更早内容后保持原来看到的位置。
  const fromEndRef = useRef(0);
  const readRef = useRef(0);
  const { history } = state;

  const read = useCallback(async (previous: SessionHistory | null) => {
    const current = ++readRef.current;
    setState({ status: 'reading', history: previous });
    try {
      const page = await getAssistantSessionPage(sessionId, previous?.nextBefore ?? undefined);
      if (current !== readRef.current) return;
      const scroll = scrollRef.current;
      fromEndRef.current = previous && scroll ? scroll.scrollHeight - scroll.scrollTop : 0;
      setState({ status: 'ready', history: previous ? applyEarlierPage(previous, page) : historyFromPage(EMPTY_HISTORY, page) });
    } catch (cause) {
      if (current !== readRef.current) return;
      setState({ status: 'failed', history: previous, error: cause instanceof Error ? cause.message : '会话历史读取失败。' });
    }
  }, [sessionId]);

  useEffect(() => {
    void read(null);
    return () => { readRef.current += 1; };
  }, [read]);

  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (scroll && state.status === 'ready') scroll.scrollTop = scroll.scrollHeight - fromEndRef.current;
  }, [state]);

  const timeline = history
    ? buildAssistantTimeline(history.messages, history.toolExecutions, history.commandAnchors, history.runTraces, history.hasMore)
    : [];
  return (
    <ScrollArea className="message-scroll" viewportRef={scrollRef} viewportTabIndex={0} fade>
      <div className="message-stream">
        {state.status === 'reading' && <p className="subagent-session-state loading-reveal" role="status">正在读取会话历史…</p>}
        {state.status === 'failed' && <>
          <p className="subagent-session-state" role="alert">{state.error}</p>
          <button type="button" className="load-earlier" onClick={() => void read(history)}>重试</button>
        </>}
        {state.status === 'ready' && state.history.hasMore && (
          <button type="button" className="load-earlier" onClick={() => void read(state.history)}>加载更早消息</button>
        )}
        {state.status === 'ready' && timeline.length === 0 && <p className="subagent-session-state">这个会话还没有消息。</p>}
        {history && timeline.map((item) => item.kind === 'trace' ? (
          <ToolExecutionGroup
            key={item.key}
            records={item.tools}
            replyVisible={Boolean(item.superseded || item.replyFollows)}
            {...(item.trace ? { trace: item.trace } : {})}
            {...(item.notes ? { notes: item.notes } : {})}
            {...(item.unanchored ? { unanchored: true } : {})}
          />
        ) : (
          <HistoryMessage key={item.message.id} message={item.message}
            author={messageExecutor(item.message, history.runTraces, history.commandAnchors, history.executors)?.name ?? 'Multivac'} />
        ))}
      </div>
    </ScrollArea>
  );
}

function HistoryMessage({ message, author }: { message: VisibleAssistantMessage; author: string }) {
  const assistant = message.role === 'assistant';
  const imageCount = message.imageIds?.length ?? 0;
  return (
    <article className={`chat-row ${message.role}`}>
      <span className="avatar" aria-hidden="true">{assistant ? <MultivacIcon /> : '你'}</span>
      <div className="chat-content">
        <span className="message-author">{assistant ? author : '你'}</span>
        {message.quote?.text && <blockquote className="message-quote"><span>{message.quote.text}</span></blockquote>}
        {/* 归档会话的图片与附件内容不可读取，只说明当时带了什么。 */}
        {imageCount > 0 && <p>{imageCount} 张图片，恢复会话后可查看</p>}
        {message.attachments?.attachments.map((file) => <p key={file.id}>附件：{file.name}</p>)}
        {message.text && (assistant
          ? <MarkdownBody text={message.text} identity={`${message.runtimeSessionId}:${message.id}`} />
          : <p>{message.text}</p>)}
      </div>
    </article>
  );
}
