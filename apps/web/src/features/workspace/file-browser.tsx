import { ArrowLeft, ArrowRight, Check, ChevronDown, ChevronRight, Columns2, Copy, FileText, Folder, FolderOpen, LoaderCircle, Maximize2, MessageSquare, PanelLeft, RefreshCw, Search, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ScrollArea } from '../../components/scroll-area.js';
import { Tooltip, modShortcut } from '../../components/tooltip.js';
import type { AssistantFileQuote, SessionFileEntry, SessionFileReference } from '@multivac/contracts';
import { listSessionFiles } from '../../data/session-files-api.js';
import { FileActions, FileActionsActive, FileSourceQuote } from './file-actions.js';
import { FileRefresh, useFileRefresh, useFileResource } from './use-file-refresh.js';
import { FileReader } from './file-reader.js';
import { directoryName, filePathLabel } from '../projects/project-directories.js';
import { MAX_EXPANDED_DIRS, navigateReading, openReading, type ReadingScene } from './reading-scene.js';
import type { UpdateReading } from './use-reading-scene.js';
import type { FileSelection } from './file-selection.js';

function DirectoryBranch({ sessionId, root, path, query, selected, onSelect, expanded, onToggle, onNotice }: {
  sessionId: string; root: string; path: string; query: string; selected: string | null; onSelect: (entry: SessionFileEntry) => void;
  expanded: string[]; onToggle: (path: string) => void; onNotice: (message: string, error: boolean) => void;
}) {
  const read = useCallback((signal: AbortSignal) => listSessionFiles(sessionId, path, query, root, signal), [sessionId, path, query, root]);
  const { value: listing, error, reload, busy } = useFileResource(read, query ? 200 : 0);
  // 读取、空目录、失败与上限说明都以树内紧凑行呈现，与子项同一缩进。
  const warning = error && <div className="browser-tree-note error" role="alert"><span>{error}</span><Tooltip content="重试"><button className="icon-button" aria-label="重试目录读取" aria-disabled={busy} onClick={busy ? undefined : reload}><RefreshCw /></button></Tooltip></div>;
  if (!listing) return warning || <p className="browser-tree-note loading-reveal" role="status"><LoaderCircle className="spin" aria-hidden="true" />正在读取…</p>;
  return <>{warning}<ul className="browser-tree">{listing.entries.map((entry) => <li key={entry.path}>
    <FileActions sessionId={sessionId} root={root} path={entry.path} kind={entry.kind} onNotice={onNotice}><Tooltip content={filePathLabel(root, entry.path)}><button type="button" aria-current={selected === entry.path ? 'true' : undefined}
      {...(entry.kind === 'directory' ? { 'aria-expanded': expanded.includes(entry.path) } : {})}
      onClick={() => entry.kind === 'file' ? onSelect(entry) : onToggle(entry.path)}>
      {/* 文件用占位代替展开箭头，使同级文件与目录图标对齐。 */}
      {entry.kind === 'directory' ? <>{expanded.includes(entry.path) ? <><ChevronDown /><FolderOpen /></> : <><ChevronRight /><Folder /></>}</> : <><span className="browser-tree-spacer" aria-hidden="true" /><FileText /></>}
      <span>{entry.name}{query && <small>{entry.path}</small>}</span>
    </button></Tooltip></FileActions>
    {entry.kind === 'directory' && expanded.includes(entry.path) && <DirectoryBranch sessionId={sessionId} root={root} path={entry.path} query="" selected={selected} onSelect={onSelect} expanded={expanded} onToggle={onToggle} onNotice={onNotice} />}
  </li>)}</ul>{!listing.entries.length && <p className="browser-tree-note">{query ? '没有匹配的文件' : '空目录'}</p>}{listing.limited && <p className="browser-tree-note">已达到浏览上限，请缩小搜索范围或展开子目录。</p>}</>;
}

/** 成功提示的停留时长。 */
const NOTICE_MS = 2000;

export function FileBrowser({ sessionId, root, reveal, onCancelReveal, reading, setReading, visible, expanded, onExpand, onReturn, onClose, onSelection, onReadingFocus, onReference }: {
  sessionId: string; root: string; expanded: boolean; onExpand: () => void; onReturn: () => void; onClose: () => void;
  reveal: Pick<SessionFileReference, 'root' | 'path'> | null; onCancelReveal: () => void;
  reading: ReadingScene; setReading: UpdateReading; visible: boolean;
  onSelection: (selection: FileSelection | null) => void; onReadingFocus: () => void; onReference: (quote: AssistantFileQuote) => void;
}) {
  // 文件操作结果以浮层提示呈现：成功短暂显示后自动消失，失败保留到手动关闭。
  const [notice, setNotice] = useState<{ message: string; error: boolean; stamp: number } | null>(null);
  const onNotice = (message: string, error: boolean) => setNotice(current => ({ message, error, stamp: (current?.stamp ?? 0) + 1 }));
  useEffect(() => {
    if (!notice || notice.error) return;
    const timer = window.setTimeout(() => setNotice(null), NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const group = useFileRefresh();
  const query = reading.search;
  const selected = reading.position.path;
  // 历史条数达到上限后仍按每次导航重建阅读器，不让同文件旧加载或滚动覆盖新目标。
  const navigation = useRef({ history: reading.history, future: reading.future, id: 0 });
  if (navigation.current.history !== reading.history || navigation.current.future !== reading.future) {
    navigation.current = { history: reading.history, future: reading.future, id: navigation.current.id + 1 };
  }
  const directoryOpen = reading.directoryOpen;
  const setDirectoryOpen = (open: boolean) => setReading((scene) => ({ ...scene, directoryOpen: open }));
  const setQuery = (search: string) => setReading((scene) => ({ ...scene, search: search.slice(0, 200) }));
  const [wide, setWide] = useState(false);
  const [readerReady, setReaderReady] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef(0);
  const copyFileRef = useRef<(() => Promise<boolean>) | null>(null);
  const browserRef = useRef<HTMLElement>(null);
  const findTrigger = useRef<HTMLButtonElement>(null);
  const directoryTrigger = useRef<HTMLButtonElement>(null);
  const previouslyWide = useRef<boolean | null>(null);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);
  useEffect(() => { setReaderReady(false); setCopied(false); }, [selected]);
  useEffect(() => {
    if (!visible) return;
    if (previouslyWide.current === true && !wide && selected) setDirectoryOpen(false);
    previouslyWide.current = wide;
  }, [visible, wide, selected]);
  useLayoutEffect(() => {
    const browser = browserRef.current;
    if (!browser) return;
    const observer = new ResizeObserver(() => { if (browser.clientWidth) setWide(browser.clientWidth >= 620); });
    observer.observe(browser);
    return () => observer.disconnect();
  }, []);
  const directoryViewport = useRef<HTMLDivElement>(null);
  const directoryContent = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const viewport = directoryViewport.current;
    const content = directoryContent.current;
    if (!viewport || !content || !visible || !directoryOpen || query || reveal?.root !== root || reveal.path !== selected) return;
    // 选中行出现后，上方已展开的目录仍可能迟到并把它挤出视口。
    const observer = new ResizeObserver(() => {
      const row = content.querySelector('button[aria-current="true"]')?.closest('li');
      if (!row) return;
      // 聚焦过渡会缩放面板，使用相对目录内容的布局坐标，避免把缩放后的距离写入 scrollTop。
      const top = row.offsetTop;
      const bottom = top + row.offsetHeight;
      if (top < viewport.scrollTop) viewport.scrollTop = top;
      else if (bottom > viewport.scrollTop + viewport.clientHeight) viewport.scrollTop = bottom - viewport.clientHeight;
    });
    observer.observe(content);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [visible, directoryOpen, query, reveal, root, selected]);
  const onSelect = (entry: SessionFileEntry) => {
    onCancelReveal();
    setReading((scene) => ({ ...openReading(scene, entry.path), directoryOpen: wide ? scene.directoryOpen : false }));
  };
  const onToggle = (path: string) => setReading((scene) => ({ ...scene, expandedDirs: scene.expandedDirs.includes(path) ? scene.expandedDirs.filter((item) => item !== path) : [...scene.expandedDirs, path].slice(-MAX_EXPANDED_DIRS) }));
  const rootName = directoryName(root);
  const jump = (target: 'previous' | 'forward' | 'chooser') => {
    onCancelReveal();
    setReading(scene => target === 'chooser' ? { ...scene, chooser: true } : navigateReading(scene, target));
  };
  const readingFile = Boolean(selected && !reading.chooser);
  const slashIndex = selected ? selected.lastIndexOf('/') : -1;
  const parentPath = selected && slashIndex >= 0 ? selected.slice(0, slashIndex) : '';
  const fileName = selected ? (slashIndex >= 0 ? selected.slice(slashIndex + 1) : selected) : '';
  const handleCopyFile = async () => {
    const ok = await copyFileRef.current?.();
    if (!ok) return;
    setCopied(true);
    window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(false), 1600);
  };
  const toggleFind = () => {
    if (!readingFile) return;
    setReading((scene) => ({ ...scene, position: { ...scene.position, findOpen: !scene.position.findOpen } }));
  };
  const branch = <DirectoryBranch key={query} sessionId={sessionId} root={root} path="" query={query} selected={selected} onSelect={onSelect} expanded={reading.expandedDirs} onToggle={onToggle} onNotice={onNotice} />;
  return <FileRefresh.Provider value={group}><FileSourceQuote.Provider value={onReference}><FileActionsActive.Provider value={visible}><section ref={browserRef} className="file-browser" aria-label="工作目录文件浏览" onKeyDown={(event) => {
    if (event.key === 'Escape' && directoryOpen && !wide) { event.stopPropagation(); setDirectoryOpen(false); directoryTrigger.current?.focus(); }
  }}>
    <header className="browser-toolbar">
      {readingFile && (
        <Tooltip content={directoryOpen ? '收起目录树' : '展开目录树'}>
          <button ref={directoryTrigger} type="button" className="icon-button" aria-label="切换文件目录" aria-pressed={directoryOpen} aria-expanded={directoryOpen} onClick={() => setDirectoryOpen(!directoryOpen)}><PanelLeft /></button>
        </Tooltip>
      )}
      {readingFile && selected ? (
        <FileActions sessionId={sessionId} root={root} path={selected} kind="file" triggerMode="inline" onNotice={onNotice}
          readingActions={[
            { label: '返回上一处阅读', icon: ArrowLeft, disabled: !reading.history.length, run: () => jump('previous') },
            { label: '前进下一处阅读', icon: ArrowRight, disabled: !reading.future.length, run: () => jump('forward') },
            { label: '选择工作目录文件', icon: FolderOpen, run: () => jump('chooser') }
          ]}>
          <span className="file-reader-breadcrumb">
            {parentPath && <><span className="file-reader-parent">{parentPath}</span><span className="file-reader-sep" aria-hidden="true">/</span></>}
            <strong className="file-reader-name">{fileName}</strong>
          </span>
        </FileActions>
      ) : (
        <FileActions sessionId={sessionId} root={root} path="" kind="directory" triggerMode="inline" tooltip={root} onNotice={onNotice}>
          <strong className="browser-root-name">{rootName}</strong>
        </FileActions>
      )}
      {readingFile && (
        <>
          <div className="browser-toolbar-group" role="group" aria-label="文件内容操作">
            <Tooltip content={copied ? '已复制文件内容' : '复制文件内容'}>
              <button type="button" className="icon-button" aria-label="复制文件内容" disabled={!readerReady} onClick={() => void handleCopyFile()}>
                {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
              </button>
            </Tooltip>
            <Tooltip content="查找原文" shortcut={modShortcut('F')}>
              <button ref={findTrigger} type="button" className="icon-button" aria-label="查找原文" aria-pressed={reading.position.findOpen} disabled={!readerReady} onClick={toggleFind}><Search /></button>
            </Tooltip>
          </div>
          <span className="browser-toolbar-divider" aria-hidden="true" />
        </>
      )}
      <div className="browser-toolbar-group" role="group" aria-label="视图操作">
        <Tooltip content="刷新文件"><button type="button" className="icon-button" aria-label="刷新文件" aria-busy={group.busy} aria-disabled={group.busy} onMouseDown={event => event.preventDefault()} onClick={group.refresh}><RefreshCw aria-hidden="true" className={group.busy ? 'spin' : ''} /></button></Tooltip>
        <Tooltip content={expanded ? '并排讨论与原文' : '放大原文'}><button type="button" className="icon-button" aria-label={expanded ? '并排讨论与原文' : '放大原文'} onClick={onExpand}>{expanded ? <Columns2 /> : <Maximize2 />}</button></Tooltip>
        {expanded && <Tooltip content="回到当前讨论"><button type="button" className="icon-button" aria-label="回到当前讨论" onClick={onReturn}><MessageSquare /></button></Tooltip>}
        <Tooltip content="关闭文件浏览"><button type="button" className="icon-button" aria-label="关闭文件浏览" onClick={onClose}><X /></button></Tooltip>
      </div>
    </header>
    {reading.notice && <p className="browser-empty" role="status">{reading.notice}</p>}
    <div className="browser-body">
      <aside className={`browser-directory ${wide ? '' : 'overlay'}`} aria-label="会话工作目录"
        onWheelCapture={onCancelReveal} onPointerDownCapture={onCancelReveal} onKeyDownCapture={onCancelReveal}
        hidden={!directoryOpen || reading.chooser || !selected}>
        <div className="browser-search-wrap">
          <label className="browser-search-pill">
            <Search />
            <input aria-label="目录文件名搜索" placeholder="搜索文件名" value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); if (query) setQuery(''); else { setDirectoryOpen(false); directoryTrigger.current?.focus(); } } }} />
            {query && <button type="button" className="browser-search-clear" aria-label="清除搜索" onClick={() => setQuery('')}><X /></button>}
          </label>
        </div>
        <ScrollArea className="browser-directory-scroll" viewportRef={directoryViewport} fade><div ref={directoryContent} style={{ position: 'relative' }}>{readingFile && branch}</div></ScrollArea>
      </aside>
      <div className="browser-reader">{reading.chooser || !selected ? <ScrollArea className="browser-chooser-scroll" fade><div className="browser-chooser">
        <div className="browser-search-wrap">
          <label className="browser-search-pill"><Search /><input aria-label="搜索工作目录文件" placeholder="搜索文件名" value={query} onChange={(event) => setQuery(event.target.value)} />{query && <button type="button" className="browser-search-clear" aria-label="清除搜索" onClick={() => setQuery('')}><X /></button>}{selected && <Tooltip content="返回当前文件"><button type="button" className="icon-button" aria-label="返回当前文件" onClick={() => setReading((scene) => ({ ...scene, chooser: false }))}><X /></button></Tooltip>}</label>
        </div>
        {!query && reading.recent.length > 0 && <><h3>最近查看</h3><ul className="browser-tree">{reading.recent.map((path) => <li key={path}><FileActions sessionId={sessionId} root={root} path={path} kind="file" onNotice={onNotice}><Tooltip content={filePathLabel(root, path)}><button onClick={() => onSelect({ kind: 'file', path, name: path.split('/').at(-1)! })}><FileText /><span>{path}</span></button></Tooltip></FileActions></li>)}</ul></>}
        <h3>{query ? '搜索结果' : '工作目录文件'}</h3>{branch}
      </div></ScrollArea> : <FileReader key={JSON.stringify([selected, navigation.current.id])} sessionId={sessionId} root={root} path={selected} position={reading.position} visible={visible}
        copyRef={copyFileRef} onReadyChange={setReaderReady} onCloseFind={() => findTrigger.current?.focus({ preventScroll: true })}
        onSelection={onSelection} onReadingFocus={onReadingFocus} onNotice={onNotice}
        onPosition={(change) => setReading((scene) => scene.position.path === selected && scene.history === reading.history && scene.future === reading.future ? { ...scene, position: { ...scene.position, ...change } } : scene)} />}</div>
    </div>
    {notice && <div key={notice.stamp} className="browser-toast" data-error={notice.error || undefined} role={notice.error ? 'alert' : 'status'}>
      <span>{notice.message}</span>
      {notice.error && <Tooltip content="关闭提示"><button type="button" className="icon-button" aria-label="关闭提示" onClick={() => setNotice(null)}><X /></button></Tooltip>}
    </div>}
  </section></FileActionsActive.Provider></FileSourceQuote.Provider></FileRefresh.Provider>;
}
