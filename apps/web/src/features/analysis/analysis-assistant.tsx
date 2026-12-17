import { useEffect, useRef, useState, type MouseEvent, type RefObject } from 'react';
import { ArrowRight, ChevronRight, Cpu, FileCode2, FileText, NotebookPen, Plus, Quote, Square, X } from 'lucide-react';
import {
  analysisEvidenceLabel,
  parseAnalysisEvidence,
  type AnalysisNotebook,
  type AnalysisToolStep,
  type AnalysisTurn,
  type Note,
} from '@multivac/contracts';
import { MultivacIcon } from '../../components/multivac-icon.js';
import { ScrollArea } from '../../components/scroll-area.js';
import { Tooltip } from '../../components/tooltip.js';
import { MarkdownBody } from '../assistant/markdown-body.js';
import { MessageActions } from '../assistant/message-copy.js';
import { ToolExecutionGroup } from '../assistant/tool-execution.js';
import type { RunTrace, ToolExecution } from '../assistant/tool-executions.js';
import { TaskFilter } from '../tasks/task-filter.js';
import { newCommandId } from '../../data/command-id.js';
import type { NoteEditorBridge, NoteInsertion } from '../notes/note-editor.js';
import { AnalysisSourcePreview } from './analysis-sources.js';
import { analysisRequest } from './analysis-api.js';

type Conversation = { profileId?: string; turns: AnalysisTurn[] };
type Draft = { question: string; quote?: { title: string; text: string; noteId: string } };
type Insert = { body: string; action: NoteInsertion; noteId: string; title: string };

const ANALYSIS_TOOL_LABELS: Readonly<Record<string, string>> = {
  read_source: '读取资料',
  read_file: '读取文件',
  list_directory: '列出目录',
  search_files: '搜索文件',
  read_git: '读取 Git',
  read_project_resource: '读取项目资料',
  web_search: '搜索网页',
  web_fetch: '读取网页',
};

function toolDisplayName(toolName: string): string {
  return ANALYSIS_TOOL_LABELS[toolName] ?? toolName;
}

function formatReadItem(raw: string): { kind: 'code' | 'source'; label: string; meta?: string } {
  const gitMatch = /^(.*):(\d+)\s+@\s+([a-f0-9]{7,64})$/u.exec(raw);
  if (gitMatch) {
    const [, fullPath = raw, line, sha = ''] = gitMatch;
    const parts = fullPath.split('/').filter(Boolean);
    const shortPath = parts.length > 3 ? parts.slice(-3).join('/') : fullPath;
    return { kind: 'code', label: `${shortPath}:${line}`, meta: sha.slice(0, 7) };
  }
  const sourceMatch = /^(.*)\s+·\s+(p\d+)$/u.exec(raw);
  if (sourceMatch) {
    return { kind: 'source', label: sourceMatch[1] ?? raw, ...(sourceMatch[2] ? { meta: sourceMatch[2] } : {}) };
  }
  if (raw.startsWith('/')) {
    const parts = raw.split('/').filter(Boolean);
    return { kind: 'code', label: parts.length > 3 ? parts.slice(-3).join('/') : raw };
  }
  return { kind: 'source', label: raw };
}

function toToolExecution(step: AnalysisToolStep, index: number, turn: AnalysisTurn): ToolExecution {
  const startedAt = turn.startedAt ?? '';
  return {
    toolCallId: step.toolCallId,
    toolName: step.toolName,
    displayName: toolDisplayName(step.toolName),
    commandId: turn.id,
    cursor: String(index + 1),
    status: step.status,
    summary: step.summary ?? (step.status === 'running' ? '正在执行…' : step.status === 'failed' ? '执行未完成' : '已完成'),
    detail: null,
    isError: step.status === 'failed',
    startedAt,
    endedAt: step.status === 'running' ? null : (turn.completedAt ?? startedAt),
    detailState: 'absent',
    authorization: null,
  };
}

function toRunTrace(turn: AnalysisTurn): { trace: RunTrace; records: ToolExecution[] } | null {
  const tools = turn.tools ?? [];
  const hasThinking = Boolean(turn.thinking?.trim());
  const isTerminalIssue = turn.status === 'failed' || turn.status === 'cancelled' || turn.status === 'interrupted';
  if (turn.status !== 'running' && !hasThinking && tools.length === 0 && !isTerminalIssue) return null;
  const records = tools.map((step, index) => toToolExecution(step, index, turn));
  const entries: RunTrace['entries'] = [];
  if (hasThinking) {
    entries.push({ kind: 'thinking', cursor: '1', text: turn.thinking!, truncated: false });
  }
  tools.forEach((step, index) => {
    entries.push({ kind: 'tool', cursor: String(index + 2), toolCallId: step.toolCallId });
  });
  const status: RunTrace['status'] = turn.status === 'running'
    ? 'running'
    : turn.status === 'completed'
      ? 'succeeded'
      : turn.status === 'cancelled'
        ? 'cancelled'
        : 'failed';
  const trace: RunTrace = {
    commandId: turn.id,
    cursor: String(entries.length + 1),
    status,
    entries,
    thinkingTruncated: false,
    startedAt: turn.startedAt ?? new Date().toISOString(),
    endedAt: turn.status === 'running' ? null : (turn.completedAt ?? turn.startedAt ?? new Date().toISOString()),
    ...(status === 'failed' && turn.reason ? { error: { code: 'ANALYSIS_FAILED', message: turn.reason } } : {}),
  };
  return { trace, records };
}

export function AnalysisAssistant({ book, active, selected, bridge, draft, setDraft, onChange, onSelect }: {
  book: AnalysisNotebook; active: boolean; selected: string | undefined;
  bridge: RefObject<NoteEditorBridge | null>; draft: Draft; setDraft(value: Draft): void;
  onChange(book: AnalysisNotebook): void; onSelect(id: string): void;
}) {
  const [conversation, setConversation] = useState<Conversation>();
  const [models, setModels] = useState<{ id: string; name: string }[]>([]);
  const [profile, setProfile] = useState<string>();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [insert, setInsert] = useState<Insert>();
  const [position, setPosition] = useState<'cursor' | 'end'>('cursor');
  const [inserting, setInserting] = useState(false);
  const [preview, setPreview] = useState<{ sourceId: string; page: number }>();
  const stream = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const pending = useRef<{ id: string; question: string }>(null);
  const base = `/${book.id}/conversation`;
  const running = conversation?.turns.at(-1)?.status === 'running';
  const turns = conversation?.turns;
  const lastTurn = turns?.at(-1);

  useEffect(() => {
    if (!active) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sseActive = false;
    let source: EventSource | undefined;

    const poll = async () => {
      try {
        const value = await analysisRequest<Conversation>(base);
        if (live) setConversation(value);
      } catch (reason) {
        if (live) setError((reason as Error).message);
      } finally {
        if (live && !sseActive) timer = setTimeout(poll, running ? 650 : 1800);
      }
    };

    void poll();

    if (typeof EventSource !== 'undefined') {
      source = new EventSource(`/api/analysis${base}/events`);
      source.onopen = () => {
        sseActive = true;
        if (timer) { clearTimeout(timer); timer = undefined; }
      };
      source.onmessage = event => {
        if (!live) return;
        try { setConversation(JSON.parse(event.data) as Conversation); } catch { /* 忽略格式异常帧。 */ }
      };
      source.onerror = () => {
        sseActive = false;
        source?.close();
        source = undefined;
        if (live && !timer) timer = setTimeout(poll, running ? 650 : 1800);
      };
    }

    return () => {
      live = false;
      if (timer) clearTimeout(timer);
      source?.close();
    };
  }, [active, base, running]);

  useEffect(() => {
    if (!active) return;
    let live = true;
    void analysisRequest<typeof models>(`${base}/models`).then(items => { if (live) setModels(items); }, reason => { if (live) setError(reason.message); });
    return () => { live = false; };
  }, [active, base]);

  useEffect(() => {
    if (!follow.current || !stream.current) return;
    stream.current.scrollTop = stream.current.scrollHeight;
  }, [
    turns?.length,
    lastTurn?.status,
    lastTurn?.streamingAnswer?.length,
    lastTurn?.thinking?.length,
    lastTurn?.tools?.length,
    lastTurn?.reads.length,
  ]);
  useEffect(() => {
    if (!insert || !active) return;
    return insert.action.preview(position, position === 'cursor' ? '将插入到这里 · 光标位置' : '将插入到这里 · 笔记末尾');
  }, [insert, position, active]);
  useEffect(() => { if (insert && selected && selected !== insert.noteId) setInsert(undefined); }, [selected, insert]);

  function report(reason: unknown) { setError((reason as Error).message); }
  async function send() {
    if (!draft.question.trim() || sending || running) return;
    const writer = bridge.current;
    const currentNote = book.notes.find(note => note.id === selected) ?? book.notes[0];
    const quoted = draft.quote;
    const question = draft.question.trim();
    const id = pending.current?.question === question ? pending.current.id : newCommandId();
    pending.current = { id, question };
    setSending(true); setError('');
    follow.current = true;
    try {
      const options = { id, question, profileId: profile ?? conversation?.profileId ?? '', noteId: currentNote?.id,
        noteBody: writer?.note.id === currentNote?.id ? writer?.draftBody() : undefined,
        quote: quoted?.text, quoteNoteId: quoted?.noteId };
      const result = await analysisRequest<Conversation>(base, 'POST', options);
      setConversation(result);
      setDraft({ question: '' });
      pending.current = null;
    } catch (reason) {
      // 连接中断时先查原轮次，避免重复发送已受理的问题。
      const result = await analysisRequest<Conversation>(base).catch(() => undefined);
      if (result?.turns.some(turn => turn.id === id)) { setConversation(result); setDraft({ question: '' }); pending.current = null; }
      else report(reason);
    } finally { setSending(false); }
  }

  async function cancelCurrent() {
    try {
      setConversation(await analysisRequest<Conversation>(`${base}/cancel`, 'POST'));
    } catch (reason) { report(reason); }
  }

  async function newNote(body: string) {
    setError(''); setFeedback('');
    try {
      const note = await analysisRequest<Note>(`/${book.id}/notes`, 'POST', { title: '分析结论', body });
      onSelect(note.id);
      onChange(await analysisRequest<AnalysisNotebook>(`/${book.id}`));
      setFeedback('已存为新笔记。');
    } catch (reason) { report(reason); }
  }

  function openInsert(body: string) {
    const writer = bridge.current;
    const action = writer?.prepareInsertion(body);
    if (!writer || !action) { setError('请打开当前笔记并处理待核对的保存后再插入。'); return; }
    setError(''); setPosition('cursor'); setInsert({ body, action, noteId: writer.note.id, title: writer.note.title });
  }

  async function apply() {
    if (!insert || inserting) return;
    setInserting(true);
    try {
      const saved = await insert.action.apply(position);
      setInsert(undefined);
      if (saved) setFeedback(`已插入并保存为版本 ${saved.revision}。`);
      else setError('插入后的草稿需要核对保存状态。');
    } catch (reason) { report(reason); }
    finally { setInserting(false); }
  }

  function evidenceClick(event: MouseEvent) {
    const link = (event.target as HTMLElement).closest<HTMLAnchorElement>('a[href^="#analysis-evidence/"]');
    const evidence = link && parseAnalysisEvidence(link.getAttribute('href') ?? '');
    if (!evidence) return;
    event.preventDefault();
    if (evidence.kind === 'source') setPreview(evidence);
    else void navigator.clipboard.writeText(analysisEvidenceLabel(evidence, true)).then(() => setFeedback('已复制路径、行号和提交 SHA。'), report);
  }

  const selectedModelId = profile ?? conversation?.profileId ?? '';
  const modelOptions = [
    { id: '', label: '全局默认模型' },
    ...models.map(model => ({ id: model.id, label: model.name })),
    ...(conversation?.profileId && !models.some(model => model.id === conversation.profileId)
      ? [{ id: conversation.profileId, label: '已选模型当前不可用' }]
      : []),
  ];

  return <aside className="an-assistant">
    <div className="an-assistant-header">
      <b>分析助手</b>
      <div className="an-scope-chips">
        <span>{book.sources.filter(source => source.checked).length} 份资料</span>
        <span>{book.projectCount} 个项目</span>
        {book.notes.length > 0 && <span>当前笔记</span>}
      </div>
    </div>
    <div className="assistant-page conversation-body">
      <section className="assistant-conversation" aria-label="分析助手对话">
        <ScrollArea
          className="message-scroll"
          viewportRef={stream}
          fade
          onClick={evidenceClick}
          onScroll={event => {
            const el = event.currentTarget;
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 36;
          }}
        >
        <div className="message-stream">
          {!turns?.length ? (
            <div className="empty-state">
              <MultivacIcon aria-hidden="true" />
              <h1>围绕资料与项目提问</h1>
              <p>勾选左侧资料或关联项目，回答会自动注明依据并可存入笔记。</p>
            </div>
          ) : turns.map(turn => {
            const visibleAnswer = turn.status === 'completed' ? turn.answer : turn.streamingAnswer;
            const runTrace = toRunTrace(turn);
            return <div className="an-turn-group" key={turn.id}>
              <article className="chat-row user">
                <div className="chat-content">
                  <span className="message-author">你</span>
                  {turn.quote && (
                    <blockquote className="message-quote">
                      <Quote aria-hidden="true" />
                      <span>
                        <cite>来自「{turn.quote.title || '未命名笔记'}」</cite>
                        {turn.quote.text}
                      </span>
                    </blockquote>
                  )}
                  <p>{turn.question}</p>
                </div>
              </article>

              {runTrace && (
                <ToolExecutionGroup
                  records={runTrace.records}
                  trace={runTrace.trace}
                  replyVisible={Boolean(visibleAnswer)}
                />
              )}

              {turn.reads.length > 0 && (
                <details className="an-trace">
                  <summary>
                    <span>{turn.status === 'running' ? `已读取 ${turn.reads.length} 项资料或文件` : `读取了 ${turn.reads.length} 项资料或文件`}</span>
                    <ChevronRight className="an-trace-chevron" aria-hidden="true" />
                  </summary>
                  <ul>
                    {turn.reads.map(read => {
                      const item = formatReadItem(read);
                      const Icon = item.kind === 'code' ? FileCode2 : FileText;
                      return (
                        <li key={read} title={read}>
                          <Icon aria-hidden="true" />
                          <span className="an-trace-label">{item.label}</span>
                          {item.meta && <code className="an-trace-meta">{item.meta}</code>}
                        </li>
                      );
                    })}
                  </ul>
                </details>
              )}

              {(visibleAnswer || (!runTrace && turn.status !== 'running' && turn.status !== 'completed')) && (
                <article className="chat-row assistant">
                  <div className="chat-content">
                    <span className="message-author">分析助手</span>
                    {visibleAnswer ? (
                      <MarkdownBody text={visibleAnswer} identity={`analysis-${turn.id}`} />
                    ) : (
                      <p role="status" className="an-turn-status">{turn.reason ?? '回答未完成。'}</p>
                    )}
                    {turn.status === 'completed' && turn.answer && (
                      <div className="an-message-actions">
                        <button type="button" className="an-btn" onClick={() => void newNote(turn.answer!)}><NotebookPen />存为新笔记</button>
                        <button type="button" className="an-btn" disabled={!book.notes.length} onClick={() => openInsert(turn.answer!)}><Plus />插入当前笔记</button>
                        <MessageActions text={turn.answer} />
                      </div>
                    )}
                  </div>
                </article>
              )}
            </div>;
          })}
        </div>
      </ScrollArea>

        <div className="assistant-composer-dock">
          {error && <p className="an-error" role="alert">{error}</p>}
          {feedback && <p className="an-hint" role="status">{feedback}</p>}
          <form className="assistant-composer" onSubmit={event => { event.preventDefault(); void send(); }}>
          {draft.quote && (
            <div className="composer-quote">
              <Quote aria-hidden="true" />
              <div className="composer-quote-body">
                <small className="quote-source">引用 · {draft.quote.title || '未命名笔记'}</small>
                <p>{draft.quote.text.slice(0, 160)}</p>
              </div>
              <div className="composer-quote-actions">
                <Tooltip content="移除引用" side="top">
                  <button type="button" className="composer-quote-remove" aria-label="移除引用" onClick={() => setDraft({ question: draft.question })}>
                    <X aria-hidden="true" />
                  </button>
                </Tooltip>
              </div>
            </div>
          )}
          <div className="composer-inline-input">
            <textarea
              aria-label="向分析助手提问"
              placeholder="结合资料和项目提问…"
              value={draft.question}
              disabled={sending}
              maxLength={12_000}
              onChange={event => setDraft({ ...draft, question: event.target.value })}
              onKeyDown={event => {
                if (event.key === 'Escape' && running && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  event.stopPropagation();
                  void cancelCurrent();
                  return;
                }
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                  event.preventDefault();
                  void send();
                }
              }}
            />
          </div>
          <div className="composer-bar">
            <div className="composer-meta">
              <TaskFilter
                label="分析助手模型"
                name="分析助手模型"
                icon={Cpu}
                appearance="field"
                className="compact-select an-model-select"
                portal
                disabled={running || sending}
                value={selectedModelId}
                options={modelOptions}
                onChange={value => setProfile(value)}
              />
            </div>
            <div className="composer-submit-actions">
              {running ? (
                <Tooltip content="停止当前回答（Esc）" side="top">
                  <button
                    type="button"
                    className="composer-send-button stop"
                    aria-label="停止分析回答"
                    onClick={() => void cancelCurrent()}
                  >
                    <Square aria-hidden="true" />
                  </button>
                </Tooltip>
              ) : (
                <Tooltip content="发送问题（Enter）" side="top">
                  <button
                    type="submit"
                    className="composer-send-button"
                    disabled={sending || !conversation || !draft.question.trim()}
                    aria-label="发送问题"
                  >
                    <ArrowRight aria-hidden="true" />
                  </button>
                </Tooltip>
              )}
            </div>
          </div>
          </form>
        </div>
      </section>
    </div>

    {insert && <section className="an-insert-pop" role="dialog" aria-label="插入当前笔记">
      <header>插入到「{insert.title || '未命名笔记'}」</header>
      <div className="an-insert-options">
        <label className={`an-option${position === 'cursor' ? ' on' : ''}`}><input type="radio" name="analysis-insert-position" checked={position === 'cursor'} onChange={() => setPosition('cursor')} />光标位置</label>
        <label className={`an-option${position === 'end' ? ' on' : ''}`}><input type="radio" name="analysis-insert-position" checked={position === 'end'} onChange={() => setPosition('end')} />笔记末尾</label>
        <p>依据标签会一起插入。插入后生成新版本，可从版本历史恢复。</p>
        <details><summary>查看回答</summary><MarkdownBody identity="analysis-insert-preview" text={insert.body} /></details>
      </div>
      <footer><button type="button" className="an-btn" disabled={inserting} onClick={() => setInsert(undefined)}>取消</button><button type="button" className="an-btn primary" disabled={inserting} onClick={() => void apply()}>插入</button></footer>
    </section>}
    {preview && <AnalysisSourcePreview bookId={book.id} sourceId={preview.sourceId} page={preview.page} onClose={() => setPreview(undefined)} />}
  </aside>;
}

export function loadAnalysisDraft(bookId: string): Draft {
  try { return JSON.parse(localStorage.getItem(`multivac:analysis-draft:${bookId}`) ?? 'null') ?? { question: '' }; }
  catch { return { question: '' }; }
}
export function saveAnalysisDraft(bookId: string, draft: Draft) { localStorage.setItem(`multivac:analysis-draft:${bookId}`, JSON.stringify(draft)); }
