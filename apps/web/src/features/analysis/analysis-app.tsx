import { createPortal } from 'react-dom';
import { PageSkeleton } from '../../components/page-skeleton.js';
import { ScrollArea } from '../../components/scroll-area.js';
import { Tooltip } from '../../components/tooltip.js';
import type { NoteEditorBridge } from '../notes/note-editor.js';
import { AnalysisAssistant, loadAnalysisDraft, saveAnalysisDraft } from './analysis-assistant.js';
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Check, ChevronDown, PanelLeft, Pencil, Plus, Trash2 } from 'lucide-react';
import type { AnalysisNotebook, AnalysisSummary } from '@multivac/contracts';
import { analysisRequest } from './analysis-api.js';
import { AnalysisSourcesPanel } from './analysis-sources.js';
import { AnalysisNotesPanel } from './analysis-notes.js';
import { AnalysisProjectPanel } from './analysis-projects.js';
import './analysis.css';

const LAST = 'multivac.analysis.last';
const steps = [
  ['1 · 添加资料', '粘贴需求，上传 PDF 或截图，添加网页链接。'],
  ['2 · 关联项目', '可关联多个项目。助手只读代码，不执行命令。'],
  ['3 · 提问并整理', '回答注明依据，可存为笔记或插入当前笔记。'],
];

export function AnalysisApp({ active }: { active: boolean }) {
  const [selected, setSelected] = useState<string>();
  const [items, setItems] = useState<AnalysisSummary[]>([]);
  const [book, setBook] = useState<AnalysisNotebook>();
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState('');
  const [menu, setMenu] = useState(false);
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [dialog, setDialog] = useState<'rename' | 'remove'>();
  const pickerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menu) return;
    function dismiss(event: Event) {
      if (!pickerRef.current?.contains(event.target as Node)) setMenu(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setMenu(false);
    }
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', onKey);
    };
  }, [menu]);

  useEffect(() => {
    if (!active || ready) return;
    let live = true;
    void (async () => {
      try {
        const list = await analysisRequest<AnalysisSummary[]>();
        const saved = localStorage.getItem(LAST);
        const id = list.find(item => item.id === saved)?.id ?? list[0]?.id;
        const opened = id ? await analysisRequest<AnalysisNotebook>(`/${id}`) : undefined;
        if (live) { setItems(list); setBook(opened); setReady(true); }
      } catch (reason) { if (live) setError((reason as Error).message); }
    })();
    return () => { live = false; };
  }, [active, ready]);

  function open(value?: AnalysisNotebook) {
    setBook(value);
    setSelected(undefined);
    setName('');
    setMenu(false);
    if (value) localStorage.setItem(LAST, value.id);
    else localStorage.removeItem(LAST);
  }

  function run(operation: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    void operation().catch(reason => setError((reason as Error).message)).finally(() => setBusy(false));
  }

  function changeBook(value: AnalysisNotebook) {
    setBook(current => current?.id === value.id ? value : current);
    setItems(items => [value, ...items.filter(item => item.id !== value.id)]);
  }

  function select(id: string) { run(async () => open(await analysisRequest(`/${id}`))); }

  function save() {
    run(async () => {
      const value = await analysisRequest<AnalysisNotebook>(dialog === 'rename' && book ? `/${book.id}` : '', dialog === 'rename' ? 'PUT' : 'POST', { name });
      setItems(items => [value, ...items.filter(item => item.id !== value.id)]);
      open(value);
      setDialog(undefined);
    });
  }

  return <div className="analysis-app">
    {error && !dialog && <div className="an-error" role="alert">{error}</div>}
    {!ready ? !error && <PageSkeleton variant="split" label="正在读取分析本…" /> : !book ? <section className="an-home"><div>
      <h2>新建分析本</h2>
      <p>把需求资料和相关项目放在一起，助手结合两边回答，结论整理成笔记。</p>
      <div className="an-steps">{steps.map(([title, description]) => <div key={title}><b>{title}</b>{description}</div>)}</div>
      <form className="an-create" onSubmit={event => { event.preventDefault(); save(); }}>
        <input aria-label="分析本名称" placeholder="分析本名称" value={name} maxLength={200} onChange={event => setName(event.target.value)} required />
        <button className="an-btn primary" disabled={busy || !name.trim()}><Plus />创建</button>
      </form>
      {items.length > 0 && <div className="an-recent"><h3>最近的分析本</h3>{items.map(item => <button key={item.id} disabled={busy} onClick={() => select(item.id)}><span>{item.name}</span><small>{item.sourceCount} 份资料 · {item.projectCount} 个项目 · {dateLabel(item.updatedAt)}</small></button>)}</div>}
    </div></section> : <div className="an-workspace" data-left-collapsed={leftCollapsed || undefined}>
      {!leftCollapsed && <aside className="an-sources">
        <div className="an-picker" ref={pickerRef}>
          <button type="button" className="an-picker-trigger" aria-label="切换分析本" aria-expanded={menu} title={`${book.name} · 更新于 ${dateLabel(book.updatedAt)}`} onClick={() => setMenu(v => !v)}>
            <strong>{book.name}</strong>
            <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
          </button>
          <Tooltip content="收起资料栏">
            <button type="button" className="an-icon" aria-label="收起资料栏" onClick={() => { setMenu(false); setLeftCollapsed(true); }}>
              <PanelLeft size={15} strokeWidth={1.75} />
            </button>
          </Tooltip>
          {menu && <div className="an-menu" role="menu">
            <small>切换分析本</small>
            {items.map(item => <button type="button" role="menuitemradio" key={item.id} aria-checked={item.id === book.id} aria-current={item.id === book.id || undefined} disabled={busy} onClick={() => select(item.id)}><span>{item.name}</span>{item.id === book.id && <Check size={14} strokeWidth={2} className="an-menu-check" aria-hidden="true" />}</button>)}
            <hr />
            <button type="button" role="menuitem" onClick={() => open()}><Plus size={14} strokeWidth={1.75} aria-hidden="true" />新建分析本</button>
            <button type="button" role="menuitem" onClick={() => { setMenu(false); setName(book.name); setDialog('rename'); }}><Pencil size={14} strokeWidth={1.75} aria-hidden="true" />重命名</button>
            <button type="button" role="menuitem" className="danger" onClick={() => { setMenu(false); setDialog('remove'); }}><Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />删除分析本</button>
          </div>}
        </div>
        <ScrollArea className="an-scroll" fade>
          <AnalysisSourcesPanel key={book.id} book={book} onChange={changeBook} />
          <hr />
          <AnalysisProjectPanel key={book.id} book={book} onChange={changeBook} />
        </ScrollArea>
      </aside>}
      <AnalysisWorkspaceNotes key={book.id} book={book} active={active} onChange={changeBook} selected={selected} onSelect={setSelected} leftCollapsed={leftCollapsed} onExpandLeft={() => setLeftCollapsed(false)} />
    </div>}
    {dialog && book && createPortal(<div className="an-scrim" onClick={event => { if (event.target === event.currentTarget && !busy) { setError(''); setDialog(undefined); } }}><form className="an-dialog" role="dialog" aria-modal="true" aria-labelledby="analysis-dialog-title" onSubmit={event => {
      event.preventDefault();
      if (dialog === 'rename') save();
      else run(async () => {
        await analysisRequest(`/${book.id}`, 'DELETE');
        try { localStorage.removeItem(`multivac:analysis-draft:${book.id}`); } catch { /* 服务端已完成删除。 */ }
        setItems(items => items.filter(item => item.id !== book.id));
        open();
        setDialog(undefined);
      });
    }}>
      <header id="analysis-dialog-title"><span>{dialog === 'rename' ? '重命名分析本' : '删除分析本'}</span></header>
      <div className="an-dialog-body">{dialog === 'rename' ? <input autoFocus aria-label="分析本名称" required value={name} maxLength={200} onChange={event => setName(event.target.value)} /> : <p>删除「{book.name}」？资料文件将一并删除，不能恢复。</p>}{error && <p className="an-error" role="alert">{error}</p>}</div>
      <footer><button type="button" className="an-btn" disabled={busy} onClick={() => { setError(''); setDialog(undefined); }}>取消</button><button className="an-btn primary" disabled={busy}>{dialog === 'rename' ? '保存' : '删除'}</button></footer>
    </form></div>, document.body)}
  </div>;
}

function dateLabel(value: string) {
  return new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(value));
}

function AnalysisWorkspaceNotes({ book, active, onChange, selected, onSelect, leftCollapsed, onExpandLeft }: {
  book: AnalysisNotebook; active: boolean; onChange(book: AnalysisNotebook): void;
  selected: string | undefined; onSelect(id: string | undefined): void;
  leftCollapsed: boolean; onExpandLeft(): void;
}) {
  const bridge = useRef<NoteEditorBridge>(null);
  const [draft, setDraft] = useState(() => loadAnalysisDraft(book.id));
  const [storageError, setStorageError] = useState('');
  function update(value: typeof draft) {
    setDraft(value);
    try { saveAnalysisDraft(book.id, value); setStorageError(''); }
    catch { setStorageError('浏览器未能保存分析助手草稿，请保留此页面。'); }
  }
  return <>
    <AnalysisNotesPanel book={book} active={active} onChange={onChange} selected={selected} onSelect={onSelect} leftCollapsed={leftCollapsed} onExpandLeft={onExpandLeft}
      bridge={value => <AnalysisEditorBridge value={value} bridge={bridge} onQuote={() => {
        const selection = value.selection;
        if (!selection) return;
        update({ ...draft, quote: { noteId: value.note.id, title: value.note.title || '未命名笔记', text: selection.text } });
        value.clearSelection();
      }} />} />
    <AnalysisAssistant book={book} active={active} selected={selected} bridge={bridge} draft={draft} setDraft={update} onChange={onChange} onSelect={onSelect} />
    {storageError && <p role="alert" className="an-draft-error">{storageError}</p>}
  </>;
}

function AnalysisEditorBridge({ value, bridge, onQuote }: {
  value: NoteEditorBridge; bridge: RefObject<NoteEditorBridge | null>; onQuote(): void;
}) {
  useLayoutEffect(() => {
    bridge.current = value;
    return () => { if (bridge.current === value) bridge.current = null; };
  }, [bridge, value]);
  return value.selection && value.selectionToolbarRoot && value.active ? createPortal(
    <div role="toolbar" className="note-selection-toolbar" onKeyDown={value.selectionToolbarKeyDown}>
      <button type="button" className="an-btn" onMouseDown={event => event.preventDefault()} onClick={onQuote}>引用提问</button>
    </div>, value.selectionToolbarRoot) : null;
}
