import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent } from 'react';
import {
  ArrowUp, Camera, CircleAlert, Clock3, FileText, Image, LoaderCircle, Mic, Plus, Quote, Square, X,
} from 'lucide-react';
import type { AssistantSession } from '../../features/assistant/assistant-session.js';
import { CANCELLED_SEND_ERRORS } from '../../features/assistant/command-feedback.js';
import { FileDraftPreview } from '../../features/assistant/file-input.js';
import { ImageDraftPreview } from '../../features/assistant/image-input.js';
import { QUEUED_SUBMISSIONS_MAX } from '../../features/assistant/session-controller.js';
import type { FailedSubmission } from '../../features/assistant/submission-recovery.js';
import { SpeechInputButton } from '../../features/speech/speech-input-button.js';
import { alignedScrollTop, composerHeight, desktopOnlyContext, COMPOSER_LINE_PX, COMPOSER_MAX_LINES } from './chat-model.js';
import { ChatSheet } from './chat-sheet.js';

const IMAGE_TYPES = 'image/png,image/jpeg,image/webp,image/gif';
/** 不支持 scrollend 的 WebView 用停止滚动的间隔代替。 */
const SCROLL_SETTLE_MS = 120;

export interface ComposerProps {
  session: AssistantSession;
  active: boolean;
  writable: boolean;
  placeholder: string;
  /** 这一轮由电脑发起：本机可以停止，但没有可排队的运行。 */
  startedElsewhere: boolean;
  stopping: boolean;
  stopError: string;
  onStop: () => void;
  onStart: () => void;
  onRejected: () => void;
}

interface Notice {
  text: string;
  tone: 'info' | 'error';
  actions?: { label: string; disabled?: boolean; run: () => void }[];
}

export function ChatComposer({
  session, active, writable, placeholder, startedElsewhere, stopping, stopError, onStop, onStart, onRejected,
}: ComposerProps) {
  const [adding, setAdding] = useState(false);
  // 录音期间保持语音按钮，避免同时输入文字时按钮被发送替换而中断录音。
  const [recording, setRecording] = useState(false);
  const [voiceRequested, setVoiceRequested] = useState(false);
  const [speechError, setSpeechError] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const cameraInput = useRef<HTMLInputElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const { pageState, imageDraft, fileDraft, runActive } = session;
  const unknown = session.pendingSubmission?.unknown ?? false;
  const blocked = desktopOnlyContext({ ...pageState, readingQuote: session.readingQuote }, session.sessionId);
  const hasContent = Boolean(pageState.draft.trim()) || imageDraft.items.length > 0 || fileDraft.items.length > 0;
  const editable = writable && !session.draftLocked && session.status === 'ready' && !session.submitting && !unknown;
  const canSend = editable && !blocked && !startedElsewhere && (runActive ? session.canQueue : session.canSubmit);

  function send() {
    if (!canSend) return;
    if (runActive) session.queueDraft();
    else void session.submitDraft({ onStart, onRejected });
  }

  function insertSpeech(text: string) {
    const element = input.current;
    const offset = element?.selectionStart ?? pageState.draft.length;
    session.updateDraft(pageState.draft.slice(0, offset) + text + pageState.draft.slice(offset));
  }

  function addFiles(event: ChangeEvent<HTMLInputElement>, draft: { add(files: File[]): unknown }) {
    const files = Array.from(event.target.files ?? []);
    // 清空后可以再次选择同一个文件。
    event.target.value = '';
    if (files.length && editable) void draft.add(files);
  }

  function choose(target: { current: HTMLInputElement | null }) {
    target.current?.click();
    setAdding(false);
  }

  const notice = composerNotice({ session, writable, blocked, unknown, startedElsewhere, hasContent, stopError, speechError });

  return (
    <div className="device-chat-composer">
      {notice && <ComposerNotice notice={notice} />}
      <QueuedMessages session={session} disabled={!editable || runActive || startedElsewhere} onStart={onStart} onRejected={onRejected} />

      {(imageDraft.items.length > 0 || imageDraft.error || fileDraft.items.length > 0 || fileDraft.error) && (
        <fieldset className="device-chat-attachments" disabled={!editable}>
          <legend className="sr-only">待发送附件</legend>
          <ImageDraftPreview draft={imageDraft} sessionId={session.sessionId} />
          <FileDraftPreview draft={fileDraft} disabled={!editable} />
        </fieldset>
      )}
      {pageState.quote && !blocked && (
        <div className="device-chat-draft-quote">
          <Quote aria-hidden="true" /><span>{pageState.quote.text}</span>
          <button type="button" className="device-chat-icon" aria-label="移除引用" disabled={!editable} onClick={session.removeQuote}>
            <X aria-hidden="true" />
          </button>
        </div>
      )}

      <div className="device-chat-input">
        <button type="button" className="device-chat-icon" aria-label="添加附件或语音" aria-haspopup="dialog"
          disabled={!editable} onClick={() => setAdding(true)}><Plus aria-hidden="true" /></button>

        <ComposerText
          inputRef={input}
          active={active}
          value={pageState.draft}
          disabled={session.status !== 'ready'}
          readOnly={session.submitting || unknown || session.draftLocked}
          placeholder={placeholder}
          onChange={session.updateDraft}
        />

        {(runActive || startedElsewhere) && (
          <button type="button" className="device-chat-icon stop" aria-label={stopping ? '正在停止' : '停止运行'}
            disabled={!writable || stopping} onClick={onStop}>
            {stopping ? <LoaderCircle className="spin" aria-hidden="true" /> : <Square aria-hidden="true" />}
          </button>
        )}
        {active && (!hasContent || recording || voiceRequested) && (
          <div className="device-chat-voice">
            <SpeechInputButton key={session.sessionId} disabled={!editable} onText={insertSpeech} onErrorChange={setSpeechError}
              autoStart={voiceRequested} onAutoStart={() => setVoiceRequested(false)} onActiveChange={setRecording} />
          </div>
        )}
        {hasContent && (
          <button type="button" className="device-chat-icon send" aria-label={runActive ? '排队发送' : '发送'}
            disabled={!canSend} onClick={send}>
            {session.submitting ? <LoaderCircle className="spin" aria-hidden="true" /> : <ArrowUp aria-hidden="true" />}
          </button>
        )}
      </div>

      <input ref={cameraInput} type="file" hidden accept="image/*" capture="environment" onChange={event => addFiles(event, imageDraft)} />
      <input ref={imageInput} type="file" hidden multiple accept={IMAGE_TYPES} onChange={event => addFiles(event, imageDraft)} />
      <input ref={fileInput} type="file" hidden multiple onChange={event => addFiles(event, fileDraft)} />

      {adding && active && (
        <ChatSheet title="添加" onClose={() => setAdding(false)}>
          <button type="button" className="device-chat-option" onClick={() => choose(cameraInput)}><Camera aria-hidden="true" />拍照</button>
          <button type="button" className="device-chat-option" onClick={() => choose(imageInput)}><Image aria-hidden="true" />从相册选择</button>
          <button type="button" className="device-chat-option" onClick={() => choose(fileInput)}><FileText aria-hidden="true" />选择文件</button>
          <button type="button" className="device-chat-option" onClick={() => { setVoiceRequested(true); setAdding(false); }}>
            <Mic aria-hidden="true" />语音输入
          </button>
        </ChatSheet>
      )}
    </div>
  );
}

/** 从一行起随内容增高，最多五行；滚动停下后对齐整行。 */
function ComposerText({ inputRef, active, value, disabled, readOnly, placeholder, onChange }: {
  inputRef: { current: HTMLTextAreaElement | null };
  active: boolean;
  value: string;
  disabled: boolean;
  readOnly: boolean;
  placeholder: string;
  onChange: (value: string) => void;
}) {
  function resize() {
    const element = inputRef.current;
    if (!element) return;
    if (!value) {
      element.style.height = `${COMPOSER_LINE_PX}px`;
      element.style.overflowY = 'hidden';
      element.scrollTop = 0;
      return;
    }
    const top = element.scrollTop;
    element.style.height = `${COMPOSER_LINE_PX}px`;
    const { scrollHeight } = element;
    element.style.height = `${composerHeight(scrollHeight)}px`;
    element.style.overflowY = scrollHeight > COMPOSER_LINE_PX * COMPOSER_MAX_LINES + 1 ? 'auto' : 'hidden';
    element.scrollTop = top;
  }

  const latestResize = useRef(resize);
  latestResize.current = resize;
  useLayoutEffect(() => { latestResize.current(); }, [value, active]);

  useEffect(() => {
    const element = inputRef.current;
    if (!element) return;
    // 按钮增减和横竖屏切换只改变宽度，换行随之变化。
    let width = element.clientWidth;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth === width) return;
      width = element.clientWidth;
      latestResize.current();
    });
    observer.observe(element);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const align = () => {
      clearTimeout(timer);
      const top = alignedScrollTop(element.scrollTop);
      if (Math.abs(top - element.scrollTop) > 0.5) element.scrollTop = top;
    };
    const onScroll = () => {
      clearTimeout(timer);
      if (!('onscrollend' in window)) timer = setTimeout(align, SCROLL_SETTLE_MS);
    };
    element.addEventListener('scroll', onScroll);
    element.addEventListener('scrollend', align);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      element.removeEventListener('scroll', onScroll);
      element.removeEventListener('scrollend', align);
    };
  }, [inputRef]);

  return (
    <label className="device-chat-text">
      <textarea ref={inputRef} rows={1} value={value} disabled={disabled} readOnly={readOnly}
        placeholder={placeholder} aria-label={placeholder} onChange={event => onChange(event.target.value)} />
    </label>
  );
}

/** 输入框上方同时只说明一件事，避免键盘弹出时挤占正文。 */
function composerNotice({ session, writable, blocked, unknown, startedElsewhere, hasContent, stopError, speechError }: {
  session: AssistantSession;
  writable: boolean;
  blocked: boolean;
  unknown: boolean;
  startedElsewhere: boolean;
  hasContent: boolean;
  stopError: string;
  speechError: string;
}): Notice | null {
  const pending = session.pendingSubmission;
  if (unknown && pending) return {
    text: pending.checking ? '正在核对发送结果…' : '发送结果未知，内容已保留。',
    tone: 'error',
    actions: [
      { label: '核对结果', disabled: !writable || pending.checking, run: () => void session.checkPendingSubmission() },
      ...(pending.confirmed ? [] : [{
        label: '重试', disabled: !session.canRetryUnknown || pending.checking, run: () => void session.retryUnknownSubmission(),
      }]),
    ],
  };

  if (session.draftLocked) return {
    text: session.saveFeedback.message, tone: 'error', actions: [{ label: '重新读取', disabled: !writable, run: session.retrySave }],
  };

  // 已放回输入框的内容就在下方，不再重复提示。
  const failed = session.failedSubmissions.findLast(item => item.restoredDraftVersion === null);
  if (failed) {
    const { pageState } = session;
    const restorable = !hasContent && !pageState.draft && !pageState.quote && !blocked
      && (!pageState.agentId || pageState.agentId === failed.agentId);
    const busy = !writable || session.submitting || session.runActive || startedElsewhere;
    return {
      text: failed.error || '消息未发送。',
      tone: 'error',
      actions: [
        {
          label: '重试', disabled: busy || desktopOnlyContext(failed, session.sessionId),
          run: () => void session.retryFailedSubmission(failed.commandId),
        },
        ...(restorable ? [{ label: '放回输入框', run: () => { session.restoreFailedSubmission(failed.commandId); } }] : []),
        { label: '忽略', run: () => session.dismissFailedSubmission(failed.commandId) },
      ],
    };
  }

  if (blocked) return { text: '草稿带有手机不支持的引用，请在电脑上处理后发送。', tone: 'error' };
  if (stopError) return { text: stopError, tone: 'error' };
  if (startedElsewhere && hasContent) return { text: '正在处理电脑发起的消息，完成后可发送。', tone: 'info' };
  if (session.runActive && hasContent && session.queuedSubmissions.length >= QUEUED_SUBMISSIONS_MAX) {
    return { text: `最多排队 ${QUEUED_SUBMISSIONS_MAX} 条消息。`, tone: 'info' };
  }

  // 失败与停止已在所属轮次中说明，这里不重复。
  const { runFeedback } = session;
  const shownInTimeline = CANCELLED_SEND_ERRORS.has(session.sendError)
    || session.runTraces.some(trace => trace.commandId === session.runFeedbackCommandId && trace.status === 'failed');
  if (session.sendError && !shownInTimeline) return { text: session.sendError, tone: 'error' };
  if (speechError) return { text: speechError, tone: 'error' };
  if (session.saveFeedback.phase === 'error' && writable) return {
    text: session.saveFeedback.message, tone: 'error', actions: [{ label: '重试', run: session.retrySave }],
  };
  if (runFeedback.phase === 'retry' || runFeedback.phase === 'compaction' || runFeedback.phase === 'reconciling') {
    return { text: runFeedback.message, tone: 'info' };
  }
  if (session.status === 'ready' && session.model.loaded && !session.model.available && !session.pageState.agentId) {
    return { text: '当前模型不可用，请更换模型或在电脑上检查设置。', tone: 'error' };
  }
  return null;
}

function ComposerNotice({ notice }: { notice: Notice }) {
  return (
    <div className={`device-chat-notice ${notice.tone}`} role={notice.tone === 'error' ? 'alert' : 'status'}>
      {notice.tone === 'error' && <CircleAlert aria-hidden="true" />}
      <span>{notice.text}</span>
      {notice.actions?.map(action => (
        <button key={action.label} type="button" disabled={action.disabled ?? false} onClick={action.run}>{action.label}</button>
      ))}
    </div>
  );
}

const queuedText = (item: FailedSubmission) => item.text.trim() || '图片或文件';

/** 排队消息只占一行；多条时在弹层中逐条处理。 */
function QueuedMessages({ session, disabled, onStart, onRejected }: {
  session: AssistantSession;
  /** 运行中或不可写时不能手动发送；运行中发送会插入当前轮。 */
  disabled: boolean;
  onStart: () => void;
  onRejected: () => void;
}) {
  const [open, setOpen] = useState(false);
  const { queuedSubmissions: items, queueHeld: held } = session;
  const first = items[0];
  const status = held ? '已暂停' : '完成后发送';

  useEffect(() => { if (items.length < 2) setOpen(false); }, [items.length]);
  if (!first) return null;

  function actions(item: FailedSubmission) {
    const unsupported = desktopOnlyContext(item, session.sessionId);
    return <>
      {held && (
        <button type="button" className="device-chat-link" disabled={disabled || unsupported}
          onClick={() => { setOpen(false); void session.sendQueued(item.commandId, { onStart, onRejected }); }}>
          {unsupported ? '在电脑发送' : '发送'}
        </button>
      )}
      <button type="button" className="device-chat-icon" aria-label="移除排队消息" onClick={() => session.removeQueued(item.commandId)}>
        <X aria-hidden="true" />
      </button>
    </>;
  }

  if (items.length === 1) return (
    <div className="device-chat-queue">
      <Clock3 aria-hidden="true" /><span>{queuedText(first)}</span><small>{status}</small>{actions(first)}
    </div>
  );

  return <>
    <button type="button" className="device-chat-queue" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <Clock3 aria-hidden="true" /><span>{items.length} 条消息排队</span><small>{status}</small>
    </button>
    {open && (
      <ChatSheet title={`${items.length} 条消息排队`} onClose={() => setOpen(false)}>
        <ul className="device-chat-queue-list">
          {items.map(item => <li key={item.commandId}><span>{queuedText(item)}</span>{actions(item)}</li>)}
        </ul>
      </ChatSheet>
    )}
  </>;
}
