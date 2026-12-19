import { validBookReference, type ReadingBook } from './reading-book.js';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Send, Square, Quote, X } from 'lucide-react';
import { type ReadingAdjacentPages, type ReadingReferenceKind, type BookReference, type ReadingDiscussion, type ReadingMessageSource } from '@multivac/contracts';
import { useAssistantSession } from '../assistant/assistant-session.js';
import type { VisibleAssistantMessage } from '../assistant/streaming-messages.js';
import { MarkdownBody } from '../assistant/markdown-body.js';
import { SessionModelContext } from '../assistant/session-model.js';
import { ModelSelector } from '../assistant/model-selector.js';
import { ScrollArea } from '../../components/scroll-area.js';
import { Tooltip } from '../../components/tooltip.js';

export function ReadingCompanion({ adjacentPages, visible, referenceKind, book, sessionId, reference, pageReference, sourceMessage, discussion, discussions, messageFocus, onActivate, onClearQuote, onLocate, onManageModels }: { adjacentPages: ReadingAdjacentPages; visible: boolean; referenceKind: ReadingReferenceKind; book: ReadingBook; sessionId: string; reference: BookReference | null; pageReference: BookReference | null; sourceMessage: ReadingMessageSource | null; discussion: ReadingDiscussion | null; discussions: ReadingDiscussion[]; messageFocus: { id: number; runtimeEntryId: string } | null; onActivate: (d: ReadingDiscussion) => void; onClearQuote: () => void; onLocate: (r: BookReference) => void; onManageModels?: (() => void) | undefined }) {
  const entry = useAssistantSession(sessionId);
  const session = entry?.session;
  const runError = session?.sendError || (session && ['failed', 'unknown'].includes(session.runFeedback.phase) ? session.runFeedback.message : '');
  const [error, setError] = useState('');
  const textarea = useRef<HTMLTextAreaElement>(null);
  const importedQuote = useRef('');
  const sourceKey = JSON.stringify([referenceKind, reference, sourceMessage]);
  useLayoutEffect(() => {
    if (session?.status !== 'ready') return;
    if (!reference || !['selection', 'follow-up'].includes(referenceKind)) { importedQuote.current = ''; return; }
    if (importedQuote.current === sourceKey) return;
    // 选区和旧阅读现场的一次性引用移入共享草稿，正文与引用由同一版本保护和恢复。
    importedQuote.current = sourceKey;
    session.setReadingQuote({ reference, ...(sourceMessage ? { sourceMessage } : {}) });
    onClearQuote();
  }, [session?.status, sourceKey]);
  const oneTimeQuote = session?.readingQuote;
  const currentReference = oneTimeQuote ? oneTimeQuote.reference : discussion?.reference ?? pageReference;
  const currentKind: ReadingReferenceKind = oneTimeQuote ? oneTimeQuote.sourceMessage ? 'follow-up' : 'selection' : discussion?.reference ? 'discussion' : 'current-page';
  const pending = session?.pendingSubmission;
  const failed = session?.failedSubmissions ?? [];
  const failuresById = new Map(failed.map(item => [`failed:${item.commandId}`, item]));
  const displayed: VisibleAssistantMessage[] = session?.timeline.flatMap(item => item.kind === 'message' ? [item.message] : []) ?? [];
  for (const failure of failed) {
    const ref = failure.contextRefs.find(ref => ref.kind === 'book');
    const message: VisibleAssistantMessage = { id: `failed:${failure.commandId}`, runtimeEntryId: `failed:${failure.commandId}`, runtimeSessionId: '', role: 'user', text: failure.text, createdAt: failure.createdAt,
      ...(ref?.kind === 'book' ? { readingReference: ref.reference, readingReferenceKind: ref.referenceKind } : {}) };
    const index = displayed.findIndex(item => item.createdAt > failure.createdAt);
    if (index < 0) displayed.push(message); else displayed.splice(index, 0, message);
  }

  const path: ReadingDiscussion[] = [];
  let level = discussion;
  while (level && !path.some(d => d.sessionId === level!.sessionId) && path.length < 16) { path.unshift(level); level = discussions.find(d => d.sessionId === level!.parentSessionId) ?? null; }
  const composing = useRef(false);
  const compositionEnded = useRef(0);
  const messages = useRef<HTMLDivElement>(null);
  const messageBody = useRef<HTMLDivElement>(null);
  const focused = useRef<number | null>(null);
  const following = useRef(true);
  const restoredGeneration = useRef<number | null>(null);
  useLayoutEffect(() => {
    const element = messages.current; if (!visible || !element || !session) return;
    if (following.current && restoredGeneration.current === session.loadGeneration && !session.loadingEarlier) element.scrollTop = element.scrollHeight;
    else if (session.pageState.anchorEntryId) {
      const target = [...element.querySelectorAll<HTMLElement>('[data-message-id]')].find(e => e.dataset.messageId === session.pageState.anchorEntryId);
      if (target) element.scrollTop = target.offsetTop - session.pageState.anchorOffsetPx;
    } else element.scrollTop = element.scrollHeight;
    restoredGeneration.current = session.loadGeneration;
    following.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
  }, [visible, session?.loadGeneration, displayed.length]);
  useLayoutEffect(() => {
    if (!visible || !messageBody.current) return;
    const observer = new ResizeObserver(() => {
      if (following.current && messages.current) messages.current.scrollTop = messages.current.scrollHeight;
    });
    observer.observe(messageBody.current); return () => observer.disconnect();
  }, [visible, session?.loadGeneration]);
  useEffect(() => {
    if (!messageFocus || !session || session.status !== 'ready' || focused.current === messageFocus.id) return;
    const target = [...(messages.current?.querySelectorAll<HTMLElement>('[data-message-id]') ?? [])].find(e => e.dataset.messageId === messageFocus.runtimeEntryId);
    if (target && messages.current) { messages.current.scrollTop = target.offsetTop; target.focus(); session.setReadingAnchor(messageFocus.runtimeEntryId, 0); focused.current = messageFocus.id; }
    else if (session.hasMore && !session.loadingEarlier && !session.historyError) session.loadEarlier();
    else if (!session.hasMore || session.historyError) { setError('来源消息已失效或历史读取失败。'); focused.current = messageFocus.id; }
  }, [messageFocus?.id, session?.status, session?.displayMessages.length, session?.loadingEarlier]);
  function send() {
    if (!currentReference || !pageReference || !session?.canSubmit || composing.current) return;
    void session.submitDraft({ clearOnSubmit: true, omitQuote: true,
      contextRefs: [{ kind: 'book', reference: structuredClone(currentReference), referenceKind: currentKind, pageReference: structuredClone(pageReference), adjacentPages: structuredClone(adjacentPages), ...(oneTimeQuote?.sourceMessage ? { sourceMessage: oneTimeQuote.sourceMessage } : {}) }],
      onStart: () => { following.current = true; textarea.current?.focus({ preventScroll: true }); },
    });
  }
  function restore(commandId: string) {
    if (session?.restoreFailedSubmission(commandId)) { setError(''); textarea.current?.focus({ preventScroll: true }); }
    else setError('请先处理当前草稿，再恢复这次提问；也可以直接重试这次提问。');
  }
  return <aside className="reading-companion" aria-label="书伴">
    {path.length > 1 && <nav className="reading-discussion-path" aria-label="讨论路径">{path.map((d, i) => <Tooltip key={d.sessionId} content={d.title}><button aria-current={d.sessionId === sessionId ? 'true' : undefined} onClick={() => onActivate(d)}>{i > 0 && ' / '}{d.title}</button></Tooltip>)}</nav>}
    {error && <div role="alert">{error}</div>}
    {session?.initialError && <div className="reading-companion-error" role="alert"><p>{session.initialError}</p><div><button className="reading-command" onClick={session.reload}>重试读取</button>{onManageModels && <button className="reading-command" onClick={onManageModels}>管理模型配置</button>}</div></div>}
    <ScrollArea viewportRef={messages} className="reading-messages" fade onScroll={event => {
      if (!visible || !session) return;
      const element = event.currentTarget;
      following.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
      if (following.current) { session.setReadingAnchor(null, 0); return; }
      const target = [...element.querySelectorAll<HTMLElement>('[data-message-id]')].find(e => !e.dataset.messageId?.startsWith('pending:') && !e.dataset.messageId?.startsWith('failed:') && e.offsetTop + e.offsetHeight > element.scrollTop);
      if (target) session.setReadingAnchor(target.dataset.messageId!, target.offsetTop - element.scrollTop);
    }}>
      {session?.hasMore && <button disabled={session.loadingEarlier} onClick={() => { following.current = false; session.loadEarlier(); }}>更早的消息</button>}{session?.historyError && <p role="alert">{session.historyError}</p>}
      <div ref={messageBody} className="reading-message-list">
        {displayed.map(message => {
          const failure = failuresById.get(message.id);
          const pendingMessage = message.id === session?.echoId ? pending : null;
          return <article tabIndex={-1} data-message-id={message.runtimeEntryId} key={message.id} className={`reading-message ${message.role}${failure ? ' reading-send-failed' : ''}`}>
            <strong>{message.role === 'user' ? '你' : '书伴'}</strong>
            {message.readingReference && message.readingReferenceKind !== 'current-page' && <Tooltip content={message.readingReference.text}><button aria-label="定位消息引用原文" className="reading-source" disabled={!validBookReference(book, message.readingReference)} onClick={() => onLocate(message.readingReference!)}><Quote size={12} aria-hidden="true" /><span>{message.readingReference.text}</span></button></Tooltip>}
            <MarkdownBody identity={message.id} text={message.text} />
            {pendingMessage && !pendingMessage.confirmed && <div className="reading-send-feedback"><span role="status">{pendingMessage.checking ? '正在核对发送结果' : pendingMessage.unknown ? '发送结果未知' : '发送中'}</span>{pendingMessage.unknown && <div><button disabled={session?.submitting || pendingMessage.checking} onClick={() => void session?.checkPendingSubmission()}>核对发送结果</button><button disabled={session?.submitting || pendingMessage.checking || !session?.model.available || session?.model.busy} onClick={() => { following.current = true; void session?.retryUnknownSubmission(); }}>按原命令重试</button></div>}</div>}
            {failure && <div className="reading-send-feedback" role="alert"><span>发送失败：{failure.error}</span><div><button disabled={session?.pageState.draft !== '' || session?.pageState.quote !== null || Boolean(oneTimeQuote)} onClick={() => restore(failure.commandId)}>恢复这次提问</button><button disabled={Boolean(pending) || session?.submitting || session?.runActive || !session?.model.available || session?.model.busy} onClick={() => { following.current = true; void session?.retryFailedSubmission(failure.commandId); }}>重试这次提问</button><button onClick={() => session?.dismissFailedSubmission(failure.commandId)}>关闭恢复提示</button></div></div>}
          </article>;
        })}
      </div>
    </ScrollArea>
    {runError && !failed.some(item => item.error === session?.sendError) && <p role="alert">{runError}</p>}
    <div className="reading-persistent-context"><span>{discussion?.reference ? '单独讨论 · 固定主题' : '围绕当前页'}</span>{discussion?.reference && <Tooltip content={discussion.reference.text}><button className="reading-tool" onClick={() => onLocate(discussion.reference!)}>定位主题原文</button></Tooltip>}</div>
    <form className="reading-composer" onSubmit={event => { event.preventDefault(); send(); }}>
      {oneTimeQuote && <div className="reading-context-preview">
        <Tooltip content={oneTimeQuote.reference.text} side="top"><button type="button" className="reading-context-source" aria-label="定位待发送原文" disabled={!validBookReference(book, oneTimeQuote.reference)} onClick={() => onLocate(oneTimeQuote.reference)}><Quote size={14} aria-hidden="true" /><span><strong>{oneTimeQuote.sourceMessage ? '继续追问 · 本次引用' : '本次引用'}<small> · 同时附上当前页</small></strong><span>{oneTimeQuote.reference.text}</span></span></button></Tooltip>
        <Tooltip content="取消本次引用" side="top"><button type="button" className="reading-icon" aria-label="取消本次引用" onClick={() => { session?.setReadingQuote(null); onClearQuote(); }}><X size={14} /></button></Tooltip>
      </div>}
      {pageReference?.imageIds?.length ? <small className="reading-image-capability">本页含图片。书伴接收图片说明与可见文字，暂不理解图像内容。</small> : null}
      {!pageReference && <span className="reading-context-loading loading-reveal" role="status">正在读取当前页原文…</span>}
      <textarea ref={textarea} aria-label="向书伴提问" placeholder="围绕当前内容提问…" rows={3} value={session?.pageState.draft ?? ''} disabled={!session || session.status !== 'ready'} onChange={event => { setError(''); session?.updateDraft(event.target.value); }} onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; compositionEnded.current = Date.now(); }} onKeyDown={event => {
        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && !composing.current && event.keyCode !== 229 && Date.now() - compositionEnded.current > 50) { event.preventDefault(); send(); }
      }} />
      <div className="reading-composer-footer">{entry && <div className="reading-model-controls"><SessionModelContext.Provider value={entry.model}><ModelSelector active={visible} running={Boolean(session?.runActive)} compact portal onManage={onManageModels} menuId={`reading-model-${sessionId}`} /></SessionModelContext.Provider></div>}<div className="reading-send-actions"><Tooltip content="发送给书伴" side="top"><button className="reading-command" aria-label="发送给书伴" disabled={!currentReference || !pageReference || !session?.canSubmit}><Send size={18} /></button></Tooltip>{session?.runActive && <Tooltip content="停止书伴" side="top"><button type="button" className="reading-command" aria-label="停止书伴" disabled={session.cancelling} onClick={() => void session.cancelCurrentRun()}><Square size={16} /></button></Tooltip>}</div></div>
    </form>
    {session?.saveFeedback.phase === 'error' && <div role="alert">{session.saveFeedback.message}<button onClick={session.retrySave}>重试保存草稿</button></div>}
  </aside>;
}
