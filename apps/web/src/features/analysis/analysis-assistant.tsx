import { useEffect, useRef, useState, type MouseEvent, type RefObject } from 'react';
import { ArrowRight, Copy, NotebookPen, Plus, X } from 'lucide-react';
import { analysisEvidenceLabel, parseAnalysisEvidence, type AnalysisNotebook, type AnalysisTurn, type Note } from '@multivac/contracts';
import { MarkdownBody } from '../assistant/markdown-body.js';
import { newCommandId } from '../../data/command-id.js';
import type { NoteEditorBridge, NoteInsertion } from '../notes/note-editor.js';
import { AnalysisSourcePreview } from './analysis-sources.js';
import { analysisRequest } from './analysis-api.js';

type Conversation = { profileId?: string; turns: AnalysisTurn[] };
type Draft = { question: string; quote?: { title: string; text: string; noteId: string } };
type Insert = { body: string; action: NoteInsertion; noteId: string; title: string };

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
  const pending = useRef<{ id: string; question: string }>(null);
  const base = `/${book.id}/conversation`;
  const running = conversation?.turns.at(-1)?.status === 'running';
  const turns = conversation?.turns;

  useEffect(() => {
    if (!active) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const value = await analysisRequest<Conversation>(base);
        if (live) setConversation(value);
      } catch (reason) { if (live) setError((reason as Error).message); }
      finally { if (live) timer = setTimeout(refresh, running ? 650 : 1800); }
    };
    void refresh();
    return () => { live = false; clearTimeout(timer); };
  }, [active, base, running]);

  useEffect(() => {
    if (!active) return;
    let live = true;
    void analysisRequest<typeof models>(`${base}/models`).then(items => { if (live) setModels(items); }, reason => { if (live) setError(reason.message); });
    return () => { live = false; };
  }, [active, base]);

  useEffect(() => { stream.current?.scrollTo({ top: stream.current.scrollHeight }); }, [turns?.length, turns?.at(-1)?.status]);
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

  return <aside className="an-assistant">
    <div className="an-assistant-header"><b>分析助手</b><select aria-label="分析助手模型" disabled={running || sending} value={profile ?? conversation?.profileId ?? ''} onChange={event => setProfile(event.target.value)}>
      <option value="">全局默认模型</option>{models.map(model => <option key={model.id} value={model.id}>{model.name}</option>)}
      {conversation?.profileId && !models.some(model => model.id === conversation.profileId) && <option value={conversation.profileId}>已选模型当前不可用</option>}
    </select></div>
    <div className="an-scope">本轮参考 <span>{book.sources.filter(source => source.checked).length} 份资料</span><span>{book.projectCount} 个项目</span>{book.notes.length > 0 && <span>当前笔记</span>}</div>
    <div className="an-stream" ref={stream} onClick={evidenceClick}>
      {turns?.map(turn => <div className="an-turn" key={turn.id}>
        <div className="an-question">{turn.quote && <blockquote>引用 · {turn.quote.title}<br />{turn.quote.text}</blockquote>}{turn.question}</div>
        <div className="an-answer">
          {turn.reads.length > 0 && <details className="an-trace"><summary>读取了 {turn.reads.length} 项资料或文件</summary><ul>{turn.reads.map(read => <li key={read}>{read}</li>)}</ul></details>}
          {turn.status === 'completed' && turn.answer ? <>
            <MarkdownBody text={turn.answer} identity={`analysis-${turn.id}`} />
            <div className="an-message-actions">
              <button type="button" className="an-btn" onClick={() => void newNote(turn.answer!)}><NotebookPen />存为新笔记</button>
              <button type="button" className="an-btn" disabled={!book.notes.length} onClick={() => openInsert(turn.answer!)}><Plus />插入当前笔记</button>
              <button type="button" className="an-icon" aria-label="复制回答" onClick={() => void navigator.clipboard.writeText(turn.answer!).then(() => setFeedback('已复制回答。'), report)}><Copy /></button>
            </div>
          </> : <p role="status">{turn.status === 'running' ? '正在阅读和回答…' : turn.reason ?? '回答未完成。'}</p>}
        </div>
      </div>)}
    </div>
    {error && <p className="an-error" role="alert">{error}</p>}
    {feedback && <p className="an-hint" role="status">{feedback}</p>}
    <form className="an-composer" onSubmit={event => { event.preventDefault(); void send(); }}>
      {draft.quote && <div className="an-quote"><NotebookPen /><span>引用 · {draft.quote.title} ·「{draft.quote.text.slice(0, 90)}」</span><button type="button" className="an-icon" aria-label="移除引用" onClick={() => setDraft({ question: draft.question })}><X /></button></div>}
      <textarea aria-label="向分析助手提问" placeholder="结合资料和项目提问…" value={draft.question} disabled={sending} maxLength={12_000} onChange={event => setDraft({ ...draft, question: event.target.value })} />
      <div className="an-composer-row">回答注明依据。你可以将回答存入笔记。
        {running ? <button className="an-btn" type="button" onClick={() => { void analysisRequest<Conversation>(`${base}/cancel`, 'POST').then(setConversation, report); }}>停止</button>
          : <button className="an-icon primary" type="submit" disabled={sending || !conversation || !draft.question.trim()} aria-label="发送问题"><ArrowRight /></button>}
      </div>
    </form>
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
