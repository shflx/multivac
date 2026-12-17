import { createPortal } from 'react-dom';
import { useEffect, useMemo, useState, type MouseEvent } from 'react';
import { ArrowLeft, ArrowRight, Plus, Upload } from 'lucide-react';
import { analysisEvidenceLabel, parseAnalysisEvidence, type AnalysisNotebook, type Note } from '@multivac/contracts';
import { NoteEditor, type NoteEditorBridge, type NoteEditorSource } from '../notes/note-editor.js';
import { clearDeletedNoteStorage } from '../notes/note-draft.js';
import '../notes/notes.css';
import { newCommandId } from '../../data/command-id.js';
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

export function AnalysisNotesPanel({ book, active, onChange, selected, onSelect, bridge }: {
  book: AnalysisNotebook; active: boolean; onChange(book: AnalysisNotebook): void;
  selected: string | undefined; onSelect(id: string | undefined): void;
  bridge?(value: NoteEditorBridge): React.ReactNode;
}) {
  const current = book.notes.find(note => note.id === selected) ?? book.notes[0];
  const [note, setNote] = useState<Note>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [deleteRoot, setDeleteRoot] = useState<HTMLSpanElement | null>(null);
  const [exportRoot, setExportRoot] = useState<HTMLSpanElement | null>(null);
  const [preview, setPreview] = useState<{ sourceId: string; page: number }>();
  const source = useMemo(() => analysisNoteSource(book.id), [book.id]);
  const base = `/${book.id}/notes`;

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

  function move(direction: number) {
    if (!current) return;
    const ids = book.notes.map(note => note.id);
    const index = ids.indexOf(current.id), target = index + direction;
    if (target < 0 || target >= ids.length) return;
    [ids[index], ids[target]] = [ids[target]!, ids[index]!];
    run(async () => onChange(await analysisRequest<AnalysisNotebook>(`${base}/order`, 'PUT', { ids })));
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
  const position = book.notes.findIndex(item => item.id === current?.id);
  return <section className="an-notes" onClick={evidenceClick}>
    <div className="an-tabs">
      <div className="an-note-tablist" role="tablist" aria-label="分析本笔记">{book.notes.map(item => <Tooltip key={item.id} content={item.title || '未命名笔记'}><button type="button" role="tab" aria-selected={item.id === current?.id} onClick={() => { onSelect(item.id); setFeedback(''); }}>{item.title || '未命名笔记'}</button></Tooltip>)}</div>
      <button type="button" className="an-icon" aria-label="新建笔记" disabled={busy} onClick={() => run(async () => {
        const created = await analysisRequest<Note>(base, 'POST', {});
        onSelect(created.id); await refresh();
      })}><Plus /></button>
      <span className="an-tab-spacer" />
      {current && <>
        <button type="button" className="an-icon" aria-label="向左移动笔记" disabled={busy || position <= 0} onClick={() => move(-1)}><ArrowLeft /></button>
        <button type="button" className="an-icon" aria-label="向右移动笔记" disabled={busy || position >= book.notes.length - 1} onClick={() => move(1)}><ArrowRight /></button>
      </>}
      <span ref={setDeleteRoot} /><span ref={setExportRoot} />
    </div>
    {error && <p className="an-error" role="alert">{error}</p>}
    {feedback && <p className="an-hint" role="status">{feedback}</p>}
    {selectedNote ? <NoteEditor key={selectedNote.id} initial={selectedNote} active={active} latestRevision={current?.revision ?? selectedNote.revision} source={source} localOnly deleteRoot={deleteRoot}
      onSaved={value => { setNote(value); void refresh().catch(reason => setError(reason.message)); }}
      onDeleted={() => { clearDeletedNoteStorage(selectedNote.id); onSelect(undefined); void refresh().catch(reason => setError(reason.message)); }}
      companion={value => <>
        {exportRoot && <ExportAnalysisNote target={exportRoot} busy={busy || value.busy} onExport={() => run(async () => {
          const saved = await value.save();
          if (!saved) throw new Error('请先保存笔记并处理版本冲突。');
          await analysisRequest(`${base}/${saved.id}/export`, 'POST', { revision: saved.revision, commandId: newCommandId(), exportId: newCommandId() });
          setFeedback('已导出到笔记库。');
        })} />}
        {bridge?.(value)}
      </>}
    /> : <p className="an-hint">{current ? '正在读取笔记…' : '还没有笔记。点击 + 创建。'}</p>}
    {preview && <AnalysisSourcePreview bookId={book.id} sourceId={preview.sourceId} page={preview.page} onClose={() => setPreview(undefined)} />}
  </section>;
}

function ExportAnalysisNote({ target, busy, onExport }: { target: HTMLElement; busy: boolean; onExport(): void }) {
  return createPortal(<button type="button" className="an-btn" disabled={busy} onClick={onExport}><Upload />导出到笔记库</button>, target);
}
