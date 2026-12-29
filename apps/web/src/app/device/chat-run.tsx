import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { ShieldAlert } from 'lucide-react';
import { useMobileWritable } from '../../data/mobile-runtime.js';
import { AuthorizationCard } from '../../features/assistant/authorization-card.js';
import { buildAssistantTimeline } from '../../features/assistant/tool-executions.js';
import { pendingAuthorizations } from '../../features/assistant/tool-authorizations.js';
import { useGlobalEvents } from '../../features/events/global-events-provider.js';
import { useTaskRequests } from '../../features/tasks/task-requests-provider.js';
import { DetailHeader, useRunningClock } from './chat-conversation.js';
import { conversationStatus } from './chat-model.js';
import { RunReader } from './chat-run-reader.js';
import { ChatScroll, ChatSkeleton, ChatTimeline, EarlierMessages, useFollowLatest } from './chat-timeline.js';
import type { DevicePageProps } from './ports.js';

function useRunReader(sessionId: string, active: boolean) {
  const { router } = useGlobalEvents();
  const reader = useMemo(() => new RunReader(sessionId, router), [sessionId, router]);
  const state = useSyncExternalStore(reader.subscribe, reader.snapshot, reader.snapshot);
  const online = useMobileWritable();

  useEffect(() => {
    if (!active) return;
    reader.start();
    return reader.close;
  }, [active, reader]);

  // 断线期间没有读到的内容，连接恢复后自动补读。
  useEffect(() => {
    if (active && online && reader.snapshot().error) reader.start();
  }, [active, online, reader]);

  return { reader, state };
}

/** 任务过程：不创建会话控制器，因此不保存草稿，也没有发送和停止；授权就地决定，与 Inbox 是同一项请求。 */
export function RunView({ active, nav, sessionId, taskId }: DevicePageProps & { sessionId: string; taskId: string }) {
  const { reader, state } = useRunReader(sessionId, active);
  const { items } = useTaskRequests();
  const { history } = state;
  const follow = useFollowLatest(active, history.messages[0]?.id);

  const timeline = useMemo(() => buildAssistantTimeline(
    history.messages, history.toolExecutions, history.commandAnchors, history.runTraces, history.hasMore,
  ), [history]);
  const replied = useMemo(() => new Set(history.messages.flatMap(message =>
    message.role === 'assistant' && message.commandId ? [message.commandId] : [])), [history.messages]);

  const authorizations = useMemo(() => items.flatMap(item =>
    item.authorization?.sessionId === sessionId ? [item.authorization] : []), [items, sessionId]);
  // 外部工具的调用依据较长，仍到 Inbox 中核对。
  const external = items.find(item => item.status === 'pending' && item.sessionId === sessionId && item.mcp);
  const awaiting = pendingAuthorizations(authorizations).length > 0 || external !== undefined;
  const trace = history.runTraces.at(-1);
  const running = trace?.status === 'running';
  const now = useRunningClock(active && running);
  const status = state.status === 'ready'
    ? conversationStatus({ awaiting, cancelling: false, running, trace, now }) : null;

  function loadEarlier() {
    follow.keepPosition();
    void reader.loadEarlier();
  }

  return (
    <section className="device-chat-page" aria-label="任务过程">
      <DetailHeader title="任务过程" status={status} onBack={nav.back} />
      <ChatScroll follow={follow} label="任务过程内容">
        {state.status === 'loading' ? <ChatSkeleton /> : state.status === 'error' ? (
          <div className="device-chat-empty" role="alert">
            <strong>任务过程未读取</strong>
            <p>{state.error}</p>
            <button type="button" className="secondary-button" onClick={reader.start}>重试</button>
          </div>
        ) : <>
          {history.hasMore && <EarlierMessages loading={state.loadingEarlier} error={state.earlierError} onLoad={loadEarlier} />}
          {!timeline.length && !history.hasMore && (
            <div className="device-chat-empty"><strong>还没有内容</strong><p>任务开始执行后，过程会显示在这里。</p></div>
          )}
          <ChatTimeline
            sessionId={sessionId}
            timeline={timeline}
            toolExecutions={history.toolExecutions}
            runTraces={history.runTraces}
            commandAnchors={history.commandAnchors}
            executors={history.executors}
            visibleReplyCommands={replied}
            authorizations={authorizations}
            renderAuthorization={request => (
              // 手机的授权决定统一由待处理请求提交，不经过会话控制器。
              <AuthorizationCard key={request.requestId} request={request} onDecide={() => undefined} />
            )}
            task={{ complete: !history.hasMore }}
          />
        </>}
      </ChatScroll>

      <footer className="device-chat-run-footer">
        {state.status === 'ready' && state.error && (
          <div className="device-chat-notice error" role="alert">
            <span>{state.error}</span><button type="button" onClick={reader.start}>重试</button>
          </div>
        )}
        {external && (
          <button type="button" className="device-chat-notice attention" onClick={() => nav.open({ kind: 'inbox', id: external.id })}>
            <ShieldAlert aria-hidden="true" /><span>有一项操作等待授权</span><b>去处理</b>
          </button>
        )}
        <div>
          <p>这个会话由任务推进，不能直接发消息。</p>
          <button type="button" className="secondary-button" onClick={() => nav.open({ kind: 'task', id: taskId })}>查看任务</button>
        </div>
      </footer>
    </section>
  );
}
