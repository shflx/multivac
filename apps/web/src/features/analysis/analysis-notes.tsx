import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { MoreHorizontal, NotebookPen, PanelLeft, Plus, Trash2, Upload } from 'lucide-react';
import { analysisEvidenceLabel, parseAnalysisEvidence, type AnalysisNotebook, type Note } from '@multivac/contracts';
import { NoteEditor, type NoteEditorBridge, type NoteEditorSource } from '../notes/note-editor.js';
import { clearDeletedNoteStorage } from '../notes/note-draft.js';
import '../notes/notes.css';
import { newCommandId } from '../../data/command-id.js';
import { PageSkeleton } from '../../components/page-skeleton.js';
import { Tooltip } from '../../components/tooltip.js';
import { analysisRequest } from './analysis-api.js';
import { AnalysisSourcePreview } from './analysis-sources.js';

export function analysisNoteSource(bookId: string): NoteEditorSource {
  const path = (id: string) => `/${bookId}/notes/${id}`;
  return {
    get: id => analysisRequest(path(id)),
    update: (id, input) => analysisRequest(path(id), 'PUT', input),
    remove: (id, input) => analysisRequest(path(id), 'DELETE', input),
    version: (id, revision) => analysisRequest(`${path(id)}/versions/${revision}`),
    versions: (id, before) => analysisRequest(`${path(id)}/versions${before ? `?before=${before}` : ''}`),
  };
}

export function AnalysisNotesPanel({ book, active, onChange, selected, onSelect, leftCollapsed, onExpandLeft, bridge }: {
  book: AnalysisNotebook; active: boolean; onChange(book: AnalysisNotebook): void;
  selected: string | undefined; onSelect(id: string | undefined): void;
  leftCollapsed?: boolean; onExpandLeft?(): void;
  bridge?(value: NoteEditorBridge): React.ReactNode;
}) {
  const current = book.notes.find(note => note.id === selected) ?? book.notes[0];
  const [note, setNote] = useState<Note>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [actionsRoot, setActionsRoot] = useState<HTMLSpanElement | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const editorBridge = useRef<NoteEditorBridge | null>(null);
  const [preview, setPreview] = useState<{ sourceId: string; page: number }>();
  const source = useMemo(() => analysisNoteSource(book.id), [book.id]);
  const base = `/${book.id}/notes`;

  useEffect(() => {
    if (!moreOpen) return;
    function dismiss(event: Event) {
      if (!moreRef.current?.contains(event.target as Node)) setMoreOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setMoreOpen(false);
    }
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', onKey);
    };
  }, [moreOpen]);

  useEffect(() => {
    if (!current) { setNote(undefined); return; }
    let live = true;
    void source.get(current.id).then(value => { if (live) setNote(value); }, reason => { if (live) setError(reason.message); });
    return () => { live = false; };
  }, [current?.id, source]);

  async function refresh() { onChange(await analysisRequest<AnalysisNotebook>(`/${book.id}`)); }
  function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError(''); setFeedback('');
    void action().catch(reason => setError(reason.message)).finally(() => setBusy(false));
  }

  function createNote() {
    run(async () => {
      const created = await analysisRequest<Note>(base, 'POST', {});
      onSelect(created.id); await refresh();
    });
  }

  function exportNote() {
    const value = editorBridge.current;
    if (!value) return;
    setMoreOpen(false);
    run(async () => {
      const saved = await value.save();
      if (!saved) throw new Error('请先保存笔记并处理版本冲突。');
      await analysisRequest(`${base}/${saved.id}/export`, 'POST', { revision: saved.revision, commandId: newCommandId(), exportId: newCommandId() });
      setFeedback('已导出到笔记库。');
    });
  }

  function evidenceClick(event: MouseEvent) {
    const link = (event.target as HTMLElement).closest<HTMLAnchorElement>('a[href^="#analysis-evidence/"]');
    const evidence = link && parseAnalysisEvidence(link.getAttribute('href') ?? '');
    if (!evidence) return;
    event.preventDefault();
    if (evidence.kind === 'source') setPreview(evidence);
    else void navigator.clipboard.writeText(analysisEvidenceLabel(evidence, true)).then(() => setFeedback('已复制完整路径、行号和提交 SHA。'), reason => setError(reason.message));
  }

  const selectedNote = note?.id === current?.id ? note : undefined;
  return <section className="an-notes" onClick={evidenceClick}>
    <div className="an-tabs">
      {leftCollapsed && onExpandLeft && (
        <Tooltip content="展开资料栏">
          <button type="button" className="an-icon" aria-label="展开资料栏" onClick={onExpandLeft}>
            <PanelLeft size={15} strokeWidth={1.75} />
          </button>
        </Tooltip>
      )}
      <div className="an-note-tablist" role="tablist" aria-label="分析本笔记">{book.notes.map(item => <Tooltip key={item.id} content={item.title || '未命名笔记'}><button type="button" role="tab" aria-selected={item.id === current?.id} onClick={() => { onSelect(item.id); setFeedback(''); }}>{item.title || '未命名笔记'}</button></Tooltip>)}</div>
      <Tooltip content="新建笔记">
        <button type="button" className="an-icon" aria-label="新建笔记" disabled={busy} onClick={createNote}><Plus size={15} strokeWidth={1.75} /></button>
      </Tooltip>
      <span className="an-tab-spacer" />
      <span className="an-editor-actions-slot" ref={setActionsRoot} />
      {current && (
        <div className="an-note-more" ref={moreRef}>
          <Tooltip content="更多笔记操作">
            <button type="button" className="an-icon" aria-label="更多笔记操作" aria-haspopup="menu" aria-expanded={moreOpen} onClick={() => setMoreOpen(v => !v)}>
              <MoreHorizontal size={15} strokeWidth={1.75} />
            </button>
          </Tooltip>
          {moreOpen && (
            <div className="an-menu an-note-menu" role="menu">
              <button type="button" role="menuitem" disabled={busy || !editorBridge.current || editorBridge.current.busy} onClick={exportNote}>
                <Upload size={14} strokeWidth={1.75} aria-hidden="true" />导出到笔记库
              </button>
              <hr />
              <button type="button" role="menuitem" className="danger" disabled={busy || !editorBridge.current || editorBridge.current.deleteDisabled} onClick={() => { setMoreOpen(false); void editorBridge.current?.remove(); }}>
                <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />{editorBridge.current?.deleteLabel ?? '删除当前笔记'}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
    {error && <p className="an-error" role="alert">{error}</p>}
    {feedback && <p className="an-hint" role="status">{feedback}</p>}
    {selectedNote ? <NoteEditor key={selectedNote.id} initial={selectedNote} active={active} latestRevision={current?.revision ?? selectedNote.revision} source={source} localOnly actionsRoot={actionsRoot}
      onSaved={value => { setNote(value); void refresh().catch(reason => setError(reason.message)); }}
      onDeleted={() => { clearDeletedNoteStorage(selectedNote.id); onSelect(undefined); void refresh().catch(reason => setError(reason.message)); }}
      companion={value => {
        editorBridge.current = value;
        return bridge?.(value) ?? null;
      }}
    /> : current ? <PageSkeleton variant="list" label="正在读取笔记…" /> : (
      <div className="an-note-empty">
        <span className="an-note-empty-icon" aria-hidden="true"><NotebookPen size={19} strokeWidth={1.75} /></span>
        <strong>还没有分析笔记</strong>
        <p>创建笔记记录调研结论，或直接把右侧助手的回答存为新笔记。</p>
        <button type="button" className="an-btn" disabled={busy} onClick={createNote}><Plus size={14} strokeWidth={1.75} />新建笔记</button>
      </div>
    )}
    {preview && <AnalysisSourcePreview bookId={book.id} sourceId={preview.sourceId} page={preview.page} onClose={() => setPreview(undefined)} />}
  </section>;
}
