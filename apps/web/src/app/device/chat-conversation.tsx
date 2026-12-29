import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, Check, ChevronDown, Info, LoaderCircle, Settings } from 'lucide-react';
import { GLOBAL_ASSISTANT_SESSION_ID, type DeviceSession } from '@multivac/contracts';
import { cancelAssistantTurn } from '../../data/assistant-api.js';
import { newCommandId } from '../../data/command-id.js';
import { useDeviceSessions } from '../../data/device-sessions.js';
import { useMobileWritable } from '../../data/mobile-runtime.js';
import { useAssistantSession, type AssistantSession } from '../../features/assistant/assistant-session.js';
import { AuthorizationCard } from '../../features/assistant/authorization-card.js';
import type { SessionModel } from '../../features/assistant/session-model.js';
import { pendingAuthorizations } from '../../features/assistant/tool-authorizations.js';
import { ChatComposer } from './chat-composer.js';
import { activityTime, conversationStatus, lastActivity, modelName, type ConversationStatus } from './chat-model.js';
import { ChatSheet } from './chat-sheet.js';
import { ChatScroll, ChatSkeleton, ChatTimeline, EarlierMessages, useFollowLatest } from './chat-timeline.js';
import type { DeviceNav, DevicePageProps } from './ports.js';

/** 运行期间每秒更新一次用时；空闲或页面隐藏时不计时。 */
export function useRunningClock(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);

  return now;
}

export function DetailHeader({ title, status, project, onBack, children }: {
  title: string;
  status: ConversationStatus | null;
  project?: string | null | undefined;
  onBack: () => void;
  children?: ReactNode;
}) {
  return (
    <header className="device-chat-header">
      <button type="button" className="device-chat-icon" aria-label="返回" onClick={onBack}><ArrowLeft aria-hidden="true" /></button>
      <div className="device-chat-heading">
        <h1>{title}</h1>
        {status && <p className={status.tone}>{[status.text, project].filter(Boolean).join(' · ')}</p>}
      </div>
      {children}
    </header>
  );
}

/** 全局 Multivac 对话：模型在标题旁切换。 */
export function GlobalChat({ active, nav }: DevicePageProps) {
  // 全局会话常驻，切换底栏时不释放。
  const entry = useAssistantSession(GLOBAL_ASSISTANT_SESSION_ID, true);

  return (
    <section className="device-chat-page" aria-label="Multivac 对话">
      <header className="device-chat-header root">
        <h1>Multivac</h1>
        {entry && <ModelButton model={entry.model} active={active} nav={nav} />}
        <button type="button" className="device-chat-icon" aria-label="设置" onClick={() => nav.open({ kind: 'settings' })}>
          <Settings aria-hidden="true" />
        </button>
      </header>
      {entry ? <Conversation session={entry.session} active={active} nav={nav} placeholder="发送消息给 Multivac"
        empty={{ title: '想到什么，直接说', text: '可以问进展、记一件事，或让它帮你创建任务。' }} /> : <ChatSkeleton />}
    </section>
  );
}

/** 工作会话：模型只显示，不能在手机上切换。 */
export function WorkChat({ active, nav, sessionId }: DevicePageProps & { sessionId: string }) {
  const entry = useAssistantSession(sessionId, active);
  const { sessions, refresh } = useDeviceSessions(active);
  const [showInfo, setShowInfo] = useState(false);
  const info = sessions?.find(session => session.sessionId === sessionId);

  const session = entry?.session;
  const running = session ? isRunning(session) : false;
  const now = useRunningClock(active && running);
  const status = session?.status === 'ready' ? conversationStatus({
    awaiting: pendingAuthorizations(session.authorizations).length > 0,
    cancelling: session.cancelling, running, trace: session.runTraces.at(-1), now,
  }) : null;

  // 一轮结束后更新列表中的运行标记与活动时间，不等下一次轮询。
  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current && !running && active) void refresh();
    wasRunning.current = running;
  }, [active, running, refresh]);

  return (
    <section className="device-chat-page" aria-label="工作会话对话">
      <DetailHeader title={info?.title ?? '工作会话'} status={status} project={info?.projectTitle} onBack={nav.back}>
        <button type="button" className="device-chat-icon" aria-label="会话信息" aria-haspopup="dialog" onClick={() => setShowInfo(true)}>
          <Info aria-hidden="true" />
        </button>
      </DetailHeader>
      {session ? <Conversation key={sessionId} session={session} active={active} nav={nav}
        placeholder={running ? '补充说明，完成后发送' : '继续对话'}
        empty={{ title: '还没有消息', text: '在下方输入，开始这个会话。' }} /> : <ChatSkeleton />}
      {showInfo && active && (
        <SessionInfo info={info} status={status?.text ?? '正在读取'} model={modelName(entry?.model.data ?? null)} onClose={() => setShowInfo(false)} />
      )}
    </section>
  );
}

function SessionInfo({ info, status, model, onClose }: {
  info: DeviceSession | undefined; status: string; model: string; onClose: () => void;
}) {
  const now = new Date();
  return (
    <ChatSheet title="会话信息" onClose={onClose}>
      <dl className="device-chat-info">
        <div><dt>标题</dt><dd>{info?.title ?? '未读取'}</dd></div>
        <div><dt>项目</dt><dd>{info ? info.projectTitle ?? '未归入项目' : '未读取'}</dd></div>
        <div><dt>状态</dt><dd>{status}</dd></div>
        <div><dt>模型</dt><dd>{model}</dd></div>
        {info && <div><dt>创建</dt><dd>{activityTime(info.createdAt, now)}</dd></div>}
        {info && <div><dt>最近活动</dt><dd>{activityTime(lastActivity(info), now)}</dd></div>}
      </dl>
      <p className="device-chat-hint">模型在电脑上切换。</p>
    </ChatSheet>
  );
}

/** 本机或电脑发起的运行都算运行中。 */
export function isRunning(session: AssistantSession): boolean {
  return session.runActive || session.runTraces.at(-1)?.status === 'running';
}

/** 正文与输入区；页头由全局对话和工作会话各自提供。 */
function Conversation({ session, active, nav, placeholder, empty }: {
  session: AssistantSession;
  active: boolean;
  nav: DeviceNav;
  placeholder: string;
  empty: { title: string; text: string };
}) {
  const writable = useMobileWritable() && nav.writable;
  const oldestId = session.displayMessages[0]?.id;
  const follow = useFollowLatest(active, oldestId);
  const trace = session.runTraces.at(-1);
  const startedElsewhere = !session.runActive && !session.submitting && trace?.status === 'running';
  const [remoteStop, setRemoteStop] = useState<{ commandId: string; pending: boolean; error: string } | null>(null);
  const currentStop = startedElsewhere && remoteStop?.commandId === trace.commandId ? remoteStop : null;

  async function stop() {
    if (!writable) return;
    if (session.runActive) {
      await session.cancelCurrentRun();
      return;
    }
    if (!startedElsewhere || currentStop?.pending) return;

    // 会话控制器只停止本机发起的一轮；电脑发起的运行直接请求停止，结果由轨迹事件更新。
    const { commandId } = trace;
    setRemoteStop({ commandId, pending: true, error: '' });
    try {
      const receipt = await cancelAssistantTurn({ commandId: newCommandId(), assistantSessionId: session.sessionId });
      if (receipt.terminalOutcome === 'rejected' || receipt.terminalOutcome === 'failed') {
        setRemoteStop({ commandId, pending: false, error: receipt.error?.message ?? '没有停止，请重试。' });
      }
    } catch (error) {
      setRemoteStop({ commandId, pending: false, error: error instanceof Error ? error.message : '没有停止，请重试。' });
    }
  }

  function loadEarlier() {
    follow.keepPosition();
    session.loadEarlier();
  }

  const showEmpty = session.status === 'ready' && !session.timeline.length && !session.hasMore;

  return <>
    <ChatScroll follow={follow} label="对话消息">
      {session.status === 'loading' ? <ChatSkeleton /> : session.status === 'error' ? (
        <div className="device-chat-empty" role="alert">
          <strong>对话未读取</strong>
          <p>{session.initialError}</p>
          <button type="button" className="secondary-button" onClick={session.reload}>重试</button>
        </div>
      ) : <>
        {session.hasMore && <EarlierMessages loading={session.loadingEarlier} error={session.historyError} onLoad={loadEarlier} />}
        {showEmpty && <div className="device-chat-empty"><strong>{empty.title}</strong><p>{empty.text}</p></div>}
        <ChatTimeline
          sessionId={session.sessionId}
          timeline={session.timeline}
          toolExecutions={session.toolExecutions}
          runTraces={session.runTraces}
          commandAnchors={session.commandAnchors}
          executors={session.executors}
          visibleReplyCommands={session.visibleReplyCommands}
          echoId={session.echoId}
          feedback={{ commandId: session.runFeedbackCommandId, phase: session.runFeedback.phase }}
          authorizations={session.authorizations}
          renderAuthorization={request => (
            <AuthorizationCard key={request.requestId} request={request}
              decision={session.authorizationDecisions[request.requestId]}
              onDecide={decision => { void session.decideAuthorization(request.requestId, decision); }} />
          )}
        />
      </>}
    </ChatScroll>
    <ChatComposer
      session={session}
      active={active}
      writable={writable}
      placeholder={placeholder}
      startedElsewhere={startedElsewhere}
      stopping={session.cancelling || Boolean(currentStop?.pending)}
      stopError={currentStop?.error ?? ''}
      onStop={() => void stop()}
      onStart={follow.toLatest}
      onRejected={follow.toLatest}
    />
  </>;
}

/** 模型名紧邻标题；运行中或断线时可以查看，不能切换。 */
function ModelButton({ model, active, nav }: { model: SessionModel; active: boolean; nav: DeviceNav }) {
  const writable = useMobileWritable() && nav.writable;
  const [open, setOpen] = useState(false);
  const { data } = model;
  const name = modelName(data);
  const reason = !writable ? '未连接，连接后可以切换。'
    : data?.disabledReason ?? (data?.running ? '正在运行，完成后可以切换。' : null);

  async function choose(profileId: string) {
    // 再次选择当前可用的模型不需要提交。
    if (data?.selection.profileId === profileId && data.selection.availability.available) {
      setOpen(false);
      return;
    }
    if (await model.change({ profileId })) setOpen(false);
  }

  return <>
    <button type="button" className="device-chat-model" aria-haspopup="dialog" aria-label={`当前模型：${name}`} onClick={() => setOpen(true)}>
      <span>{name}</span>{model.busy ? <LoaderCircle className="spin" aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
    </button>
    {open && active && (
      <ChatSheet title="选择模型" onClose={() => setOpen(false)}>
        <p className="device-chat-hint">{reason ?? '只影响 Multivac 对话，从下一条消息开始使用。'}</p>
        {(model.error || model.readError) && (
          <p className="device-chat-sheet-error" role="alert">
            <span>{model.error ?? model.readError}</span>
            <button type="button" disabled={model.busy} onClick={() => void model.refresh()}>重新读取</button>
          </p>
        )}
        {!data && !model.readError && <p className="device-chat-hint" role="status">正在读取模型…</p>}
        {data?.options.map(option => {
          const selected = option.profileId === data.selection.profileId;
          return (
            <button key={option.profileId} type="button" className="device-chat-option" aria-pressed={selected}
              disabled={Boolean(reason) || model.busy || !option.availability.available} onClick={() => void choose(option.profileId)}>
              <span>
                {option.displayName}
                <small>{option.availability.available ? option.modelId : option.availability.message ?? '当前不可用'}</small>
              </span>
              {selected && <Check aria-hidden="true" />}
            </button>
          );
        })}
      </ChatSheet>
    )}
  </>;
}
