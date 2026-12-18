import { ArrowDown, ArrowUp, Check, Copy, Search, X } from 'lucide-react';
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ScrollArea } from '../../components/scroll-area.js';
import { Tooltip, modShortcut } from '../../components/tooltip.js';
import type { SessionFileContent } from '@multivac/contracts';
import { readSessionFile } from '../../data/session-files-api.js';
import { MarkdownBody } from '../assistant/markdown-body.js';
import { fileLineRangeError, fileLocationElement, findTextRanges, isolatedHtml } from './file-preview.js';
import type { ReadingPosition } from './reading-scene.js';
import { captureFileSelection, type FileSelection } from './file-selection.js';
import { FileActions } from './file-actions.js';
import { highlightFileLines } from './file-syntax.js';

export function FileReader({ sessionId, root, path, position, onPosition, visible, onSelection, onReadingFocus, onNotice }: {
  sessionId: string; root: string; path: string; position: ReadingPosition; onPosition: (change: Partial<ReadingPosition>) => void; visible: boolean;
  onNotice: (message: string, error: boolean) => void;
  onSelection: (selection: FileSelection | null) => void; onReadingFocus: () => void;
}) {
  const [content, setContent] = useState<SessionFileContent | null>(null);
  const [error, setError] = useState('');
  const [locationError, setLocationError] = useState('');
  const lineTarget = position.line !== undefined || position.endLine !== undefined;
  const htmlPreview = content?.kind === 'html' && !lineTarget;
  const markdownPreview = content?.kind === 'markdown' && !lineTarget;
  const rangeError = content ? fileLineRangeError(content.text, position) : null;
  const findOpen = position.findOpen;
  const query = position.query;
  const setFindOpen = (findOpen: boolean) => onPosition({ findOpen });
  const setQuery = (query: string) => onPosition({ query: query.slice(0, 200) });
  const [match, setMatch] = useState(0);
  const [count, setCount] = useState(0);
  const [frameVersion, setFrameVersion] = useState(0);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef(0);
  const article = useRef<HTMLElement>(null);
  const scrollViewport = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const report = useRef({ position, onPosition, visible, onSelection, onReadingFocus });
  report.current = { position, onPosition, visible, onSelection, onReadingFocus };
  const restored = useRef(false);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);
  useEffect(() => {
    const abort = new AbortController();
    setContent(null); setError(''); setLocationError(''); setMatch(0); restored.current = false;
    void readSessionFile(sessionId, path, root, abort.signal).then((value) => { if (!abort.signal.aborted) setContent(value); })
      .catch((reason: unknown) => { if (!abort.signal.aborted) setError(reason instanceof Error ? reason.message : '文件读取失败。'); });
    return () => abort.abort();
  }, [sessionId, root, path]);
  const html = useMemo(() => htmlPreview && content ? isolatedHtml(content.text) : '', [content, htmlPreview]);
  const highlighted = useMemo(() => content && !htmlPreview && !markdownPreview ? highlightFileLines(content.path, content.text) : null, [content, htmlPreview, markdownPreview]);
  const textLines = useMemo(() => content?.text.split('\n') ?? [], [content]);
  const lineStyle = { '--reader-line-digits': Math.max(2, String(textLines.length).length) } as CSSProperties;
  const openFind = () => { setFindOpen(true); requestAnimationFrame(() => input.current?.focus()); };
  useLayoutEffect(() => {
    if (!visible) { restored.current = false; return; }
    const host = htmlPreview ? frame.current?.contentDocument?.body : article.current;
    if (!host || !content) return;
    setLocationError(rangeError ?? '');
    if (rangeError) { restored.current = false; return; }
    const target = fileLocationElement(host, position);
    if ((lineTarget || position.section) && !target) {
      setLocationError('引用位置无法在当前预览中定位，请核对原文。');
      restored.current = false;
      return;
    }
    const scroll = htmlPreview ? host.ownerDocument.scrollingElement : scrollViewport.current;
    if (!scroll) return;
    if (position.positioned) { scroll.scrollTop = position.scrollTop; scroll.scrollLeft = position.scrollLeft; }
    else target?.scrollIntoView({ block: 'start' });
    restored.current = true;
  }, [content, frameVersion, visible, htmlPreview, position.line, position.endLine, position.section, position.positioned, rangeError]);
  useEffect(() => {
    const host = htmlPreview ? frame.current?.contentDocument?.body : article.current;
    if (!host) return;
    const scroll = htmlPreview ? host.ownerDocument.scrollingElement : scrollViewport.current;
    const target = htmlPreview ? host.ownerDocument : scroll;
    if (!target) return;
    const save = () => { if (report.current.visible && restored.current && scroll) { report.current.onSelection(null); report.current.onPosition({ scrollTop: scroll.scrollTop, scrollLeft: scroll.scrollLeft, positioned: true }); } };
    target.addEventListener('scroll', save);
    return () => target.removeEventListener('scroll', save);
  }, [content, frameVersion, htmlPreview]);
  useEffect(() => {
    const host = htmlPreview ? frame.current?.contentDocument?.body : article.current;
    if (!host) return;
    const document = host.ownerDocument;
    const capture = () => {
      if (!report.current.visible) return;
      const rect = htmlPreview ? frame.current?.getBoundingClientRect() : null;
      report.current.onSelection(captureFileSelection(host, { sessionId, root, path }, rect ? { left: rect.left, top: rect.top } : undefined));
    };
    const activate = () => report.current.onReadingFocus();
    const key = (event: KeyboardEvent) => {
      if (htmlPreview && (event.ctrlKey || event.metaKey) && event.key === 'f') { event.preventDefault(); openFind(); }
      if (event.key === 'Escape' && host.contains(document.getSelection()?.anchorNode ?? null)) { event.preventDefault(); event.stopPropagation(); document.getSelection()?.removeAllRanges(); report.current.onSelection(null); }
    };
    document.addEventListener('selectionchange', capture);
    host.addEventListener('pointerdown', activate);
    host.addEventListener('focusin', activate);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('selectionchange', capture); host.removeEventListener('pointerdown', activate); host.removeEventListener('focusin', activate); document.removeEventListener('keydown', key); };
  }, [content, frameVersion, sessionId, root, path, htmlPreview]);
  const findChanged = useRef(false);
  useLayoutEffect(() => {
    const host = htmlPreview ? frame.current?.contentDocument?.body : article.current;
    if (!host) return;
    const ranges = findTextRanges(host, findOpen ? query : '');
    setCount(ranges.length);
    const current = ranges[match % (ranges.length || 1)];
    const view = host.ownerDocument.defaultView!;
    // CSS Highlight 保留原文本节点，查找不破坏 React 渲染、选区或引用快照。
    view.CSS.highlights.set('file-matches', new view.Highlight(...ranges));
    view.CSS.highlights.set('file-current', new view.Highlight(...(current ? [current] : [])));
    if (current && findChanged.current && visible) current.startContainer.parentElement?.scrollIntoView({ block: 'center', inline: 'nearest' });
    findChanged.current = false;
    return () => { view.CSS.highlights.delete('file-matches'); view.CSS.highlights.delete('file-current'); };
  }, [query, match, findOpen, content, frameVersion, visible, htmlPreview]);
  const closeFind = () => { setFindOpen(false); trigger.current?.focus(); };
  const stepMatch = (delta: number) => {
    if (!count) return;
    findChanged.current = true;
    setMatch((current) => ((current + delta) % count + count) % count);
  };
  const copyFileContent = async () => {
    if (!content) return;
    try {
      await navigator.clipboard.writeText(content.text);
      setCopied(true);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1600);
    } catch {
      onNotice('复制失败，请检查剪贴板权限。', true);
    }
  };
  const slashIndex = path.lastIndexOf('/');
  const parentPath = slashIndex >= 0 ? path.slice(0, slashIndex) : '';
  const fileName = slashIndex >= 0 ? path.slice(slashIndex + 1) : path;

  return <div className="file-reader" onKeyDown={(event) => { if ((event.metaKey || event.ctrlKey) && event.key === 'f') { event.preventDefault(); event.stopPropagation(); openFind(); } }}>
    <header className="file-reader-bar">
      <FileActions sessionId={sessionId} root={root} path={path} kind="file" onNotice={onNotice}>
        <Tooltip content={`${root}/${path}`} align="start">
          <span className="file-reader-breadcrumb">
            {parentPath && <><span className="file-reader-parent">{parentPath}</span><span className="file-reader-sep" aria-hidden="true">/</span></>}
            <strong className="file-reader-name">{fileName}</strong>
          </span>
        </Tooltip>
      </FileActions>
      <div className="file-reader-actions">
        <Tooltip content={copied ? '已复制文件内容' : '复制文件内容'}>
          <button type="button" className="icon-button" aria-label="复制文件内容" disabled={!content} onClick={() => void copyFileContent()}>
            {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
          </button>
        </Tooltip>
        <Tooltip content="查找原文" shortcut={modShortcut('F')}>
          <button ref={trigger} type="button" className="icon-button" aria-label="查找原文" disabled={!content} onClick={openFind}><Search /></button>
        </Tooltip>
      </div>
    </header>
    {findOpen && (
      <div className="browser-search content-find-bar">
        <Search />
        <input
          ref={input}
          aria-label="原文内查找"
          placeholder="在文件中查找…"
          value={query}
          onChange={(event) => { findChanged.current = true; setQuery(event.target.value); setMatch(0); }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') { event.preventDefault(); stepMatch(event.shiftKey ? -1 : 1); }
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeFind(); }
          }}
        />
        <span>{query ? `${count ? (match % count) + 1 : 0}/${count}${count === 5000 ? '+' : ''}` : ''}</span>
        <Tooltip content="查找上一个" shortcut="⇧↵"><button type="button" className="icon-button" aria-label="查找上一个" disabled={!count} onClick={() => stepMatch(-1)}><ArrowUp /></button></Tooltip>
        <Tooltip content="查找下一个" shortcut="↵"><button type="button" className="icon-button" aria-label="查找下一个" disabled={!count} onClick={() => stepMatch(1)}><ArrowDown /></button></Tooltip>
        <Tooltip content="收起原文查找" shortcut="Esc"><button type="button" className="icon-button" aria-label="收起原文查找" onClick={closeFind}><X /></button></Tooltip>
      </div>
    )}
    {locationError && <p className="browser-empty" role="alert">{locationError}</p>}
    {error ? <p className="browser-empty" role="alert">{error}</p> : !content ? <p className="browser-empty loading-reveal" role="status">正在读取文件…</p> : htmlPreview ?
      <iframe ref={frame} title={`预览 ${path}`} className="discussion-html" sandbox="allow-same-origin" referrerPolicy="no-referrer" srcDoc={html} onLoad={() => setFrameVersion((value) => value + 1)} /> :
      <ScrollArea className="discussion-content-scroll" viewportRef={scrollViewport} orientation={markdownPreview ? 'vertical' : 'both'} fade>
        <article ref={article} className={`discussion-content${markdownPreview ? '' : ' code-content'}`} tabIndex={0} aria-label={`预览 ${path}`}>
          {markdownPreview ? <MarkdownBody text={content.text} identity={`file-${sessionId}-${path}`} sourceLines /> : (
            <div className="discussion-code" style={lineStyle}>
              {textLines.map((line, index) => (
                <div className={`content-line${!rangeError && position.line !== undefined && index + 1 >= position.line && index + 1 <= (position.endLine ?? position.line) ? ' location-line' : ''}`} data-line={index + 1} key={index}>
                  <span className="content-line-number" aria-hidden="true">{index + 1}</span>
                  <code>{highlighted ? highlighted[index]?.map((part, partIndex) => (
                    <Fragment key={partIndex}>
                      {part.scopes.reduceRight<ReactNode>((child, className, scopeIndex) => (
                        <span className={className} key={scopeIndex}>{child}</span>
                      ), part.text)}
                    </Fragment>
                  )) : line || ' '}</code>
                </div>
              ))}
            </div>
          )}
        </article>
      </ScrollArea>}
  </div>;
}
