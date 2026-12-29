import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Pencil, Plus, Star } from 'lucide-react';
import { IMAGE_LIMITS, type DailyCommand, type DailyDraft, type DailyImage } from '@multivac/contracts';
import { mobileStorage, mobileWritable, useMobileWritable } from '../../data/mobile-runtime.js';
import { entrySchema, openDailyDraft, type PreviewDraft } from '../../data/mobile-daily.js';
import { newCommandId } from '../../data/command-id.js';
import { Tooltip } from '../../components/tooltip.js';
import { ImagePreview } from '../assistant/image-gallery.js';
import { uploadDailyImage, type DailyAnalysisInput } from './daily-api.js';
import { DailyImageThumbnail } from './daily-image-thumbnail.js';
import { DailyPreview } from './daily-preview.js';
import { DailyFields } from './daily-tags.js';
import { dayLabel, type DailyProject } from './daily-view.js';
import { dailyPasteThreshold, parseDaily, parseDailyLines, suggestDailyProjects } from './daily-parser.js';
import type { DailyMutate } from './daily-row.js';

type EntryProps = {
  /** 记下并同时建任务；返回 false 表示用户取消，此时没有写入，输入原样保留。远程与手机不提供。 */
  onCreateTask?: (draft: DailyDraft) => Promise<boolean>;
  /** 没有图片时的占位文字；窄屏入口用较短的说法。 */
  placeholder?: string;
  today: string; date: string | null; zone: string; active: boolean; projects: readonly DailyProject[]; mutate: DailyMutate;
};

export function DailyEntry(props: EntryProps) {
  const [reset, setReset] = useState(0);
  const baseline = JSON.stringify([props.today, props.date, props.zone]);
  return <EntryEditor key={mobileStorage() ? `${baseline}:${reset}` : 'browser'} {...props}
    baseline={baseline} reset={() => setReset(n => n + 1)} />;
}

function EntryEditor({ today, date, zone, active, projects, mutate, onCreateTask, placeholder = '记一件事，或粘贴文字/图片…', baseline, reset }: EntryProps & {
  baseline: string; reset(): void;
}) {
  const writable = useMobileWritable();
  const [storage] = useState(mobileStorage);
  const [slot] = useState(() => openDailyDraft(storage, date ? 'entry:today' : 'entry:undated', baseline, entrySchema));
  const [text, setText] = useState(slot.value?.text ?? '');
  const [preview, setPreview] = useState<PreviewDraft | null>(slot.value?.preview ?? null);
  const [analysis, setAnalysis] = useState<DailyAnalysisInput | null>(() => preview
    ? { text: text.trim(), zone, fallbackDate: date, files: [] } : null);
  const [images, setImages] = useState<{ id: string; file: File; url: string }[]>([]);
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const imagePicker = useRef<HTMLInputElement>(null);
  const [savingAnalysis, setSavingAnalysis] = useState(false);
  const [patch, setPatch] = useState<Partial<DailyDraft>>(slot.value?.patch ?? {});
  useLayoutEffect(() => {
    slot.save(text || preview ? { text, patch, preview } : null);
  }, [slot, text, patch, preview]);

  useEffect(() => {
    if (!active && !storage && preview) setPreview(null);
  }, [active, storage, preview]);

  // 部分添加成功时页面可能已切走，仍需把剩余行写回原对象。
  const updatePreview = useCallback((next: PreviewDraft) => {
    slot.save({ text, patch, preview: next });
    setPreview(next);
  }, [slot, text, patch]);

  const [editTags, setEditTags] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [helpStyle, setHelpStyle] = useState<CSSProperties>();
  const helpId = useId();
  const help = useRef<HTMLDivElement>(null);
  const helpTrigger = useRef<HTMLButtonElement>(null);
  const helpPopup = useRef<HTMLElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<Extract<DailyCommand, { kind: 'create' }> | null>(null);
  const uploaded = useRef<{ key: string; images: DailyImage[] } | null>(null);
  const shadow = useRef<HTMLDivElement>(null);
  const projectAnchor = useRef<HTMLSpanElement>(null);
  const projectSuggestions = useRef<HTMLDivElement>(null);
  const entry = useRef<HTMLTextAreaElement>(null);
  const pendingCaret = useRef<number | null>(null);
  const projectListId = useId();
  const [caret, setCaret] = useState<number | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [composing, setComposing] = useState(false);
  const [optionIndex, setOptionIndex] = useState(0);
  const lines = text.split('\n').length;
  const multiline = lines > 1;
  const { item: parsed, tokens } = parseDaily(text, today, date, projects);
  const item = { ...parsed, ...patch };
  const project = projects.find(p => p.projectId === item.projectId);
  const suggestions = caret !== null && !dismissed && !composing && !busy && !analysis && !multiline && !parsed.projectId
    ? suggestDailyProjects(text, caret, projects) : null;
  const activeOption = suggestions?.options[Math.min(optionIndex, suggestions.options.length - 1)];
  const anchorOffset = suggestions?.start;

  function syncScroll(input: HTMLTextAreaElement) {
    if (shadow.current) shadow.current.scrollLeft = input.scrollLeft;
    const anchor = projectAnchor.current;
    const menu = projectSuggestions.current;
    if (!anchor || !menu || !input.form) return;
    const formRect = input.form.getBoundingClientRect();
    const anchorRect = anchor.getBoundingClientRect();
    const anchorLeft = Math.max(anchorRect.left, input.getBoundingClientRect().left);
    const offset = anchorLeft - formRect.left - input.form.clientLeft;
    const top = anchorRect.bottom - formRect.top - input.form.clientTop + 6;
    menu.style.setProperty('--daily-project-offset', `${offset}px`);
    menu.style.setProperty('--daily-project-top', `${top}px`);
  }

  // 项目候选沿用单行输入的镜像，按实际字形和横向滚动定位到 #。
  function renderPlainText(start: number, end: number) {
    if (anchorOffset === undefined || anchorOffset < start || anchorOffset >= end) return text.slice(start, end);
    return <>{text.slice(start, anchorOffset)}<span ref={projectAnchor}>{text[anchorOffset]}</span>{text.slice(anchorOffset + 1, end)}</>;
  }

  useLayoutEffect(() => {
    const input = entry.current;
    if (anchorOffset === undefined || !input) return;
    syncScroll(input);
    const observer = new ResizeObserver(() => syncScroll(input));
    observer.observe(input);
    return () => observer.disconnect();
  }, [anchorOffset, text]);

  useLayoutEffect(() => {
    if (pendingCaret.current === null) return;
    entry.current?.focus({ preventScroll: true });
    entry.current?.setSelectionRange(pendingCaret.current, pendingCaret.current);
    pendingCaret.current = null;
  }, [text]);

  useEffect(() => {
    if (!helpOpen) return;
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !help.current?.contains(event.target) && !helpPopup.current?.contains(event.target)) setHelpOpen(false);
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, [helpOpen]);

  useLayoutEffect(() => {
    if (!helpOpen) return;
    // 用 fixed portal 贴靠 ? 按钮并自适应上下翻转，避免被列表滚动区或底部导航遮挡。
    const place = () => {
      const trigger = helpTrigger.current;
      const popup = helpPopup.current;
      if (!trigger || !popup) return;
      const rect = trigger.getBoundingClientRect();
      const width = popup.offsetWidth || Math.min(296, window.innerWidth - 24);
      const height = popup.offsetHeight || 220;
      const margin = 12;
      const left = Math.max(margin, Math.min(rect.right - width, window.innerWidth - width - margin));
      const spaceBelow = window.innerHeight - rect.bottom - margin;
      const spaceAbove = rect.top - margin;
      const top = spaceBelow >= height + 8 || spaceBelow >= spaceAbove
        ? Math.min(rect.bottom + 8, window.innerHeight - height - margin)
        : Math.max(margin, rect.top - height - 8);
      setHelpStyle({ top, left });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [helpOpen]);

  function updateCaret(input: HTMLTextAreaElement) {
    const offset = input.selectionStart === input.selectionEnd ? input.selectionEnd : null;
    if (offset === caret) return;
    setCaret(offset);
    setDismissed(false);
    setOptionIndex(0);
  }

  function chooseProject(project: DailyProject) {
    if (!suggestions) return;
    const rest = text.slice(suggestions.end);
    const tag = `#${project.name}`;
    const separator = /^\s/u.test(rest) ? '' : ' ';
    pendingCaret.current = suggestions.start + tag.length + 1;
    setText(text.slice(0, suggestions.start) + tag + separator + rest);
    setPatch(changes => ({ ...changes, projectId: project.projectId }));
    setDismissed(true);
  }

  useEffect(() => () => {
    imagesRef.current.forEach(image => URL.revokeObjectURL(image.url));
  }, []);

  function addImages(files: File[]) {
    if (!files.length || busy || savingAnalysis) return;
    const allFiles = [...images.map(image => image.file), ...files];
    if (allFiles.length > IMAGE_LIMITS.count || allFiles.reduce((size, file) => size + file.size, 0) > IMAGE_LIMITS.totalBytes) {
      setError('最多添加 4 张图片，总大小不超过 20 MiB。');
      return;
    }
    if (files.some(file => file.size === 0 || file.size > IMAGE_LIMITS.bytes)) {
      setError('请添加有效图片，单张不超过 10 MiB。');
      return;
    }
    if (files.some(file => !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type))) {
      setError('支持静态 PNG、JPEG、WebP 和 GIF 图片。');
      return;
    }
    setImages([...images, ...files.map(file => ({ id: newCommandId(), file, url: URL.createObjectURL(file) }))]);
    invalidateAnalysis();
    setError('');
    entry.current?.focus();
  }

  function removeImage(id: string) {
    setImages(current => {
      const removed = current.find(image => image.id === id);
      if (removed) URL.revokeObjectURL(removed.url);
      return current.filter(image => image.id !== id);
    });
    setPreviewIndex(null);
    invalidateAnalysis();
    setError('');
    entry.current?.focus();
  }

  async function create(items: DailyDraft[], withTask = false) {
    if (!mobileWritable() || !slot.current() || busy || !items.length) return;
    if (items.some(item => !item.title || item.title.length > 200)) { setError('请填写 1–200 字的事项标题。'); return; }
    setError('');
    setBusy(true);
    try {
      let nextItems = items;
      if (images.length) {
        const key = images.map(image => image.id).join(',');
        const persisted = uploaded.current?.key === key
          ? uploaded.current.images
          : await Promise.all(images.map(({ file }) => uploadDailyImage(file)));
        uploaded.current = { key, images: persisted };
        nextItems = items.map(item => ({ ...item, images: persisted }));
      }
      if (!mobileWritable() || !slot.current()) return;
      if (withTask) {
        if (!onCreateTask || !await onCreateTask(nextItems[0]!)) return;
        clear();
        return;
      }
      const command = pending.current && JSON.stringify(pending.current.items) === JSON.stringify(nextItems) ? pending.current
        : { kind: 'create' as const, commandId: newCommandId(), items: nextItems };
      pending.current = command;
      if (await mutate(command)) {
        clear();
      }
    } catch (error) {
      setError(error instanceof Error ? error.message : '图片上传失败，请重试。');
    } finally {
      setBusy(false);
      // 等待期间输入框被禁用而失去焦点；无论成功、失败还是取消，都能接着输入。
      if (withTask) requestAnimationFrame(() => entry.current?.focus());
    }
  }

  function clear() {
    slot.clear();
    pending.current = null;
    uploaded.current = null;
    imagesRef.current.forEach(image => URL.revokeObjectURL(image.url));
    setImages([]);
    setPreviewIndex(null);
    setText(''); setPatch({}); setEditTags(false);
  }

  function invalidateAnalysis() {
    setPreview(null);
    setAnalysis(null);
  }

  function analyze(text: string) {
    if (!mobileWritable()) return;
    setPreview(null);
    setError('');
    setEditTags(false);
    setHelpOpen(false);
    setAnalysis({ text: text.trim(), zone, fallbackDate: date, files: images.map(image => image.file) });
  }

  function closeAnalysis(added: boolean) {
    if (added) clear();
    invalidateAnalysis();
    entry.current?.focus();
  }

  if (slot.conflict) return <section className="daily-entry-compose" role="alert">
    <p>日期或时区已变化，旧草稿仅供核对。</p>
    <textarea aria-label="原录入草稿" readOnly value={text} />
    {preview?.rows.map(row => <p key={row.id}>{row.item.title} {row.quote ?? row.item.source?.quote}</p>)}
    <button type="button" onClick={() => { slot.clear(); reset(); }}>丢弃旧草稿</button>
  </section>;

  const canCreateTask = !!onCreateTask && !multiline && !analysis && !!text.trim();
  const showRecognition = !analysis && !multiline && !!text && (tokens.length > 0 || editTags);
  const analyzeButton = <button type="button" className="daily-analyze" aria-label="事项分析"
    disabled={!writable || busy || !!analysis || (!text.trim() && !images.length)} onClick={() => analyze(text)}>
    <span aria-hidden="true">✦</span>
    <span aria-hidden="true"><span className="daily-analyze-prefix">事项</span>分析</span>
  </button>;

  return <div className="daily-entry-compose" onKeyDownCapture={event => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing || !helpOpen) return;
    event.preventDefault();
    event.stopPropagation();
    setHelpOpen(false);
    if (document.activeElement !== entry.current) helpTrigger.current?.focus();
  }}>
    <form className="daily-entry" onSubmit={event => {
      event.preventDefault();
      if (analysis || busy || !text.trim()) return;
      void create(multiline ? parseDailyLines(text, today, date, projects) : [item]);
    }}>
      {images.length > 0 && <div className="daily-entry-images" role="group" aria-label="已添加的图片">
        {images.map(({ id, file, url }, index) => {
          const name = !file.name || file.name === 'image.png' ? `截图 ${index + 1}` : file.name;
          return <DailyImageThumbnail key={id} url={url} name={name} disabled={savingAnalysis}
            onPreview={() => setPreviewIndex(index)} onRemove={() => removeImage(id)} />;
        })}
        {images.length < IMAGE_LIMITS.count && <Tooltip content="继续添加图片"><button type="button" className="daily-entry-image-more" aria-label="继续添加图片"
          disabled={busy || savingAnalysis} onClick={() => imagePicker.current?.click()}>
          <Plus size={15} strokeWidth={1.8} aria-hidden="true" />
        </button></Tooltip>}
      </div>}
      <div className="daily-entry-line">
        <input ref={imagePicker} type="file" hidden multiple accept="image/png,image/jpeg,image/webp,image/gif"
          aria-label="选择图片文件" onChange={event => {
            addImages(Array.from(event.currentTarget.files ?? []));
            event.currentTarget.value = '';
          }} />
        <Tooltip content="添加图片"><button type="button" className="daily-entry-help-trigger daily-entry-image-add" aria-label="添加图片"
          disabled={busy || savingAnalysis} onClick={() => imagePicker.current?.click()}>＋</button></Tooltip>
        <div className="daily-entry-text">
          {!multiline && <div ref={shadow} className="daily-entry-shadow" aria-hidden="true">
            {tokens.map(({ start, end, kind }, index) => <span key={start}>{renderPlainText(tokens[index - 1]?.end ?? 0, start)}
              <mark className={kind}>{text.slice(start, end)}</mark></span>)}{renderPlainText(tokens.at(-1)?.end ?? 0, text.length)}
          </div>}
          <textarea ref={entry} aria-label="写下事项" placeholder={images.length ? '填写事项标题，回车添加，Ctrl+回车分析…' : placeholder} rows={Math.min(lines, 5)}
            wrap={multiline ? 'soft' : 'off'} className={multiline ? undefined : 'single-line'}
            aria-controls={suggestions?.options.length ? projectListId : undefined}
            aria-activedescendant={activeOption ? `${projectListId}-${activeOption.projectId}` : undefined}
            value={text} disabled={busy} readOnly={savingAnalysis} onChange={event => {
              setText(event.target.value); setPatch({}); setError('');
              invalidateAnalysis();
              updateCaret(event.currentTarget); setDismissed(false); setOptionIndex(0);
            }} onFocus={event => updateCaret(event.currentTarget)} onBlur={() => setCaret(null)}
            onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
            onScroll={event => syncScroll(event.currentTarget)} onSelect={event => {
              syncScroll(event.currentTarget); updateCaret(event.currentTarget);
            }}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (suggestions && event.key === 'Escape') {
                event.preventDefault(); event.stopPropagation(); setDismissed(true); return;
              }
              if (activeOption && suggestions) {
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  const direction = event.key === 'ArrowDown' ? 1 : -1;
                  const count = suggestions.options.length;
                  event.preventDefault();
                  setOptionIndex((suggestions.options.indexOf(activeOption) + count + direction) % count);
                  return;
                }
                if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey) {
                  event.preventDefault(); chooseProject(activeOption); return;
                }
              }
              if (event.key === 'Enter' && event.metaKey && !event.shiftKey && !event.ctrlKey && !event.altKey) {
                if (!canCreateTask || busy) return;
                event.preventDefault();
                void create([item], true);
                return;
              }
              if (event.key !== 'Enter' || analysis || busy || event.shiftKey || event.metaKey || event.altKey) return;
              event.preventDefault();
              if (event.ctrlKey) {
                if (text.trim() || images.length) analyze(text);
              } else if (!text.trim() && images.length) {
                setError('请填写事项标题，或按 Ctrl+回车分析图片。');
              } else {
                event.currentTarget.form?.requestSubmit();
              }
            }}
            onPaste={event => {
              const pastedImages = Array.from(event.clipboardData.files).filter(file => file.type.startsWith('image/'));
              if (pastedImages.length) {
                event.preventDefault();
                addImages(pastedImages);
                return;
              }
              // 有图片或已在分析时，粘贴文字只更新草稿。
              if (analysis || images.length || !mobileWritable()) return;
              const original = event.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n');
              const paste = original.trim();
              if (paste.length > dailyPasteThreshold || /^[^\n]{1,36}\s\d{1,2}:\d{2}\n/u.test(paste) || paste.split('\n').filter(line => line.trim()).length > 100) {
                event.preventDefault(); setText(original); setPatch({}); analyze(paste);
              } else if (!storage && paste.includes('\n')) {
                event.preventDefault(); void create(parseDailyLines(paste, today, date, projects));
              }
            }} />
        </div>
        <div ref={help} className="daily-entry-help">
          <button ref={helpTrigger} type="button" className="daily-entry-help-trigger" aria-label="输入用法"
            aria-expanded={helpOpen} aria-controls={helpOpen ? helpId : undefined} onClick={() => setHelpOpen(open => !open)}>?</button>
          {helpOpen && createPortal(<section ref={helpPopup} id={helpId} className="daily-entry-help-popup" style={helpStyle} aria-label="输入语法">
            <dl>
              <dt>时间</dt><dd><mark className="time">明天 10:30</mark> 开评审会</dd>
              <dt>重点</dt><dd>交水费 <mark className="important">!</mark></dd>
              <dt>项目</dt><dd>输入 <mark className="projectId">#</mark> 选择项目</dd>
            </dl>
            <ul className="daily-help-shortcuts">
              <li><kbd>↵</kbd><span>只记下来</span></li>
              {onCreateTask && <li><kbd>⌘+↵</kbd><span>记下来，并创建任务</span></li>}
              <li><kbd>Ctrl+↵</kbd><span>智能分析并整理</span></li>
              <li><kbd>粘贴 / ＋</kbd><span>导入长文本或图片</span></li>
            </ul>
          </section>, document.body)}
        </div>
        {canCreateTask && <Tooltip content="记下来，并建好任务（⌘+回车）"><button type="button" className="daily-create-task" disabled={busy}
          onClick={() => void create([item], true)}>创建任务</button></Tooltip>}
        {analyzeButton}
      </div>
      {showRecognition && <div className="daily-recognition">
        <span>识别为</span>
        {(item.date || item.time) && <button type="button" className="daily-tag time" onClick={() => setEditTags(!editTags)}>{item.date && dayLabel(item.date, today).split(' · ')[0]} {item.time}</button>}
        {item.important && <button type="button" className="daily-tag important" onClick={() => setEditTags(!editTags)}><Star size={11} aria-hidden="true" />重点</button>}
        {project && <button type="button" className="daily-tag project" onClick={() => setEditTags(!editTags)}>{project.name}</button>}
        <span className="daily-recognition-actions">
          <span className="daily-recognition-help"><kbd>↵</kbd> 直接添加</span>
          <Tooltip content={editTags ? '收起属性编辑' : '修改识别属性'}><button type="button" className="daily-recognition-edit" aria-label={editTags ? '收起属性编辑' : '修改识别属性'}
            aria-expanded={editTags} onClick={() => setEditTags(!editTags)}>
            <Pencil size={13} strokeWidth={1.75} aria-hidden="true" />
          </button></Tooltip>
        </span>
      </div>}
      {!!text && !multiline && editTags && <DailyFields item={item} projects={projects} today={today} onChange={changes => setPatch({ ...patch, ...changes })} />}
      {suggestions && <div ref={projectSuggestions} className="daily-project-suggestions">
        {suggestions.options.length ? <div role="listbox" id={projectListId} aria-label="关联项目候选">
          {suggestions.options.map((candidate, index) => <button key={candidate.projectId} id={`${projectListId}-${candidate.projectId}`} type="button"
            tabIndex={-1} role="option" aria-selected={candidate === activeOption}
            className={`task-filter-option${candidate === activeOption ? ' selected' : ''}`}
            onMouseDown={event => event.preventDefault()} onMouseEnter={() => setOptionIndex(index)} onClick={() => chooseProject(candidate)}>
            <span>{candidate.name}</span>
          </button>)}
        </div> : <p role="status">{projects.length ? '没有匹配的项目' : '暂无可关联的项目'}</p>}
      </div>}
    </form>
    {error && <p role="alert">{error}</p>}
    {active && analysis && <DailyPreview restored={preview} onDraft={updatePreview} input={analysis} today={today} projects={projects}
      mutate={command => slot.current() ? mutate(command) : Promise.resolve(false)}
      saving={savingAnalysis} onSavingChange={setSavingAnalysis} onClose={closeAnalysis} />}
    {previewIndex !== null && previewIndex < images.length && <ImagePreview
      sources={images.map(image => ({ url: image.url, alt: image.file.name || '剪贴板图片' }))}
      start={previewIndex} close={() => setPreviewIndex(null)} />}
  </div>;
}
