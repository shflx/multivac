import { positionRank, validBookReference, blockPosition, indexedPosition, type ReadingBook } from './reading-book.js';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type SetStateAction } from 'react';
import { ArrowLeft, Bookmark, ChevronLeft, ChevronRight, Highlighter, MessageSquare, MoreHorizontal, PanelLeft, Pencil, Plus, X } from 'lucide-react';
import { bookLocation, readingNoteLocation, assistantQuoteWithinLimit, type ReadingNoteDraft, type AssistantBookQuote, type BookReference, type Book, type BookPosition } from '@multivac/contracts';
import { newCommandId } from '../../data/command-id.js';
import { captureBookSelection, createPositionRanker, measureReadingPages, pageForPosition, type ReadingPage } from './reading-layout.js';
import { useReadingAnnotations } from './use-reading-annotations.js';
import { ReadingAnnotations, highlightedParagraphs } from './reading-annotations.js';
import { ensureBookCompanion, listReadingDiscussions, createReadingDiscussion } from '../../data/reading-api.js';
import { useWorkbenchEvents } from '../workbench/workbench-sync-provider.js';
import { ReadingCompanion } from './reading-companion.js';
import { useReadingNotes } from './use-reading-notes.js';
import { ReadingNoteCard, ReadingNotesPanel, noteDraft } from './reading-notes.js';
import { restoreReadingScene, readingPanelLayout } from './reading-scene.js';
import { useNarrowViewport } from '../../app/narrow-viewport.js';
import { ReadingActionsMenu, useReadingFloating } from './reading-floating.js';
import { ReadingToc } from './reading-toc.js';
import { ReadingTabs } from './reading-tabs.js';
import { useBookPagination } from './use-book-pagination.js';
import { getCachedBookWindow } from './reading-window-cache.js';
import { ReadingParagraphContent } from './reading-images.js';
import { captureReadingImageZoomView, ReadingImageZoom, ReadingImageZoomControls, type ReadingImageZoomView } from './reading-image-zoom.js';
import { ReadingPdfPage, type PdfPageState } from './reading-pdf-page.js';
import { ScrollArea } from '../../components/scroll-area.js';
import { Tooltip } from '../../components/tooltip.js';

export function ReadingReader({ book, shelf, shelfActions, active, loadingContent, loadPosition, discussionRequest, positionRequest, onHandover, onReport, onManageModels }: { book: ReadingBook; loadingContent: boolean; loadPosition: (position: BookPosition) => Promise<boolean>; shelf: ReactNode; shelfActions: ReactNode; active: boolean; discussionRequest?: { id: number; sessionId: string } | null; positionRequest?: { id: number; position: BookPosition; version: string } | null; onHandover: (quote: AssistantBookQuote) => void; onManageModels: () => void; onReport: (report: { title: string; reference: BookReference; discussionId: string | null } | null) => void }) {
  const [scene, setScene] = useState(() => restoreReadingScene(book));
  const isPdf = book.format === 'pdf';
  const pdfChapters = book.index?.chapters ?? book.chapters;
  const pdfNumber = Math.min(pdfChapters.length, Math.max(1, scene.pdfPage ?? pdfChapters.findIndex(c => c.id === scene.position.chapterId) + 1));
  const [pdfState, setPdfState] = useState<PdfPageState | null>(null);
  const [pdfLocatedPosition, setPdfLocatedPosition] = useState<BookPosition | null>(null);
  const narrow = useNarrowViewport();
  const [width, setWidth] = useState(1200);
  const layout = readingPanelLayout(scene, width, narrow);
  const [pages, setPages] = useState<ReadingPage[]>([]);
  const [measuredBox, setMeasuredBox] = useState('');
  const [imageZoom, setImageZoom] = useState(1);
  const imageZoomStage = useRef<HTMLDivElement>(null);
  const imageZoomView = useRef<ReadingImageZoomView | null>(null);
  const pendingImageTurn = useRef<{ position: BookPosition; imageId: string | null; context: string } | null>(null);
  const previousImageZoomKey = useRef('');
  const measuredBook = useRef<ReadingBook | null>(null);
  const [readyImages, setReadyImages] = useState<Set<string>>(() => new Set());
  const imageReady = useCallback((id: string, ready: boolean) => setReadyImages(previous => {
    if (previous.has(id) === ready) return previous;
    const next = new Set(previous); if (ready) next.add(id); else next.delete(id); return next;
  }), []);
  const images = useMemo(() => new Map(book.chapters.flatMap(chapter => chapter.paragraphs.flatMap(paragraph => (paragraph.images ?? []).map(image => [image.id, image] as const)))), [book]);
  const [input, setInput] = useState('');
  const [fontOpen, setFontOpen] = useState(false);
  const [error, setError] = useState('');
  function rightOpen(tab: 'companion' | 'notes' | 'highlights', value: SetStateAction<boolean>) {
    setScene(s => {
      const current = s.right.open && s.right.tab === tab;
      const open = typeof value === 'function' ? value(current) : value;
      if (!open && s.right.tab !== tab) return s;
      return { ...s, right: { open, tab }, lastSide: 'right', pane: open ? 'right' : 'reader' };
    });
  }
  const notesOpen = scene.right.open && scene.right.tab === 'notes';
  const setNotesOpen = (value: SetStateAction<boolean>) => rightOpen('notes', value);
  const [cardOpen, setCardOpen] = useState(false);
  const reportRef = useRef(onReport); reportRef.current = onReport;
  const notes = useReadingNotes(book.id);
  const [located, setLocated] = useState<BookReference | null>(null);
  const companionOpen = scene.right.open && scene.right.tab === 'companion';
  const setCompanionOpen = (value: boolean) => rightOpen('companion', value);
  const [companionId, setCompanionId] = useState<string | null>(null);
  const [discussions, setDiscussions] = useState<import('@multivac/contracts').ReadingDiscussion[]>([]);
  const [discussionPending, setDiscussionPending] = useState<import('@multivac/contracts').CreateReadingDiscussion | null>(null);
  const [messageFocus, setMessageFocus] = useState<{ id: number; sessionId: string; runtimeEntryId: string } | null>(null);
  const discussionBusy = useRef(false);
  const companionQuote = scene.companionQuote;
  const setCompanionQuote = (value: import('@multivac/contracts').BookReference | null) => setScene(s => ({ ...s, companionQuote: value, companionSource: null }));
  const discussion = discussions.find(d => d.sessionId === companionId) ?? null;
  const [selection, setSelection] = useState<ReturnType<typeof captureBookSelection>>(null);
  const annotations = useReadingAnnotations(book.id);
  const highlighted = useMemo(() => highlightedParagraphs(book, annotations.records, notes.state.notes, located), [book, annotations.records, notes.state.notes, located]);
  const root = useRef<HTMLElement>(null);
  const flow = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const fontButton = useRef<HTMLButtonElement>(null);
  const noteOpener = useRef<HTMLElement | null>(null);
  const navigationButton = useRef<HTMLButtonElement>(null);
  const rightButton = useRef<HTMLButtonElement>(null);
  const [moreAnchor, setMoreAnchor] = useState<HTMLElement | null>(null);
  const selectionFloating = useReadingFloating(root, selection?.rect ?? null, false, Boolean(selection));
  const fontFloating = useReadingFloating(root, fontButton.current, false, fontOpen);
  useLayoutEffect(() => {
    if (!active || !root.current) return;
    const observer = new ResizeObserver(([entry]) => { if (entry?.contentRect.width) setWidth(entry.contentRect.width); });
    observer.observe(root.current); return () => observer.disconnect();
  }, [active]);
  function toggleNavigation() {
    setScene(s => { const open = !layout.left; return { ...s, navigation: open, lastSide: 'left', pane: open ? 'navigation' : 'reader' }; });
  }
  function stepFontSize(delta: number) {
    setScene(s => ({ ...s, fontSize: Math.min(32, Math.max(14, s.fontSize + delta)) }));
  }
  function returnReader(side: 'left' | 'right') {
    setScene(s => ({ ...s, pane: 'reader', ...(layout.compact ? {} : side === 'left' ? { navigation: false } : { right: { ...s.right, open: false } }) }));
    (side === 'left' ? navigationButton.current : rightButton.current)?.focus();
  }
  const ranker = useMemo(() => createPositionRanker(book), [book]);
  const imagePage = scene.imageId ? pages.findIndex(page => page.imageIds?.includes(scene.imageId!)) : -1;
  const pageIndex = isPdf ? pdfNumber - 1 : imagePage >= 0 ? imagePage : pageForPosition(book, pages, scene.position, ranker);
  const pdfCurrent = isPdf && pdfState?.number === pdfNumber ? pdfState : null;
  const pdfAnchor = pdfCurrent?.reference ?? pdfCurrent?.anchor;
  const flowPage = isPdf ? undefined : pages[pageIndex];
  const page = isPdf ? pdfAnchor ? { start: pdfAnchor.start, end: pdfAnchor.end, reference: pdfAnchor } : undefined : flowPage;
  const pagination = useBookPagination(isPdf ? undefined : book.index, viewport.current?.clientWidth ? `${viewport.current.clientWidth}/${viewport.current.clientHeight}/${scene.fontSize}` : '', active, root);
  const totalPages = isPdf ? pdfChapters.length : pagination.needed ? pagination.data?.total ?? 0 : pages.length;
  const pageNumber = isPdf ? pdfNumber : pagination.ready ? (pagination.data?.offsets[book.block ?? 0] ?? 0) + pageIndex + 1 : 0;
  function adjacentPage(delta: number) {
    const target = pageNumber + delta;
    if (!pagination.ready || target < 1 || target > totalPages) return null;
    if (isPdf) {
      const chapter = pdfChapters[target - 1]!;
      const first = chapter.paragraphs[0], last = chapter.paragraphs.at(-1);
      // 相邻页只传位置；不把预加载正文混入当前页。
      if (!first || !last || chapter.paragraphs.reduce((n, p) => n + ('length' in p ? p.length : p.text.length) + 1, -1) > 16000) return null;
      return { start: { chapterId: chapter.id, paragraphId: first.id, offset: 0 }, end: { chapterId: chapter.id, paragraphId: last.id, offset: 'length' in last ? last.length : last.text.length } };
    }
    if (pagination.data) {
      const block = pagination.data.offsets.findLastIndex(offset => offset < target);
      return pagination.data.blocks[block]?.[target - pagination.data.offsets[block]! - 1] ?? null;
    }
    const page = pages[target - 1]; return page ? { start: page.start, end: page.end, ...(page.imageIds?.length ? { imageIds: page.imageIds } : {}) } : null;
  }
  function jump() {
    const value = Number(input || pageNumber);
    if (!Number.isInteger(value) || value < 1 || value > totalPages) { setError('页码超出范围。'); return; }
    if (isPdf) { turn(value - 1); return; }
    if (pagination.data) {
      const block = pagination.data.offsets.findLastIndex(offset => offset < value);
      const target = pagination.data.blocks[block]?.[value - pagination.data.offsets[block]! - 1];
      if (target) void move(target.start, false, target.imageIds?.[0]);
    } else turn(value - 1, false);
  }
  useEffect(() => {
    if (isPdf || !active || !pagination.ready || !book.index) return;
    for (const block of [(book.block ?? 0) + 1, (book.block ?? 0) - 1]) {
      if (block >= 0 && block < book.index.blockCount) void getCachedBookWindow(book.id, block).catch(() => undefined);
    }
  }, [active, pagination.ready, book.id, book.block, book.index]);
  const pageReady = isPdf ? Boolean(pdfCurrent?.ready) : pagination.ready && !loadingContent && measuredBook.current === book && (!book.index || indexedPosition(book.index, scene.position)?.block === book.block) && Boolean(page) && measuredBox === `${viewport.current?.clientWidth}/${viewport.current?.clientHeight}/${scene.fontSize}`;
  const imageZoomContext = active && !isPdf ? `${book.id}/${book.version}/${viewport.current?.clientWidth}/${viewport.current?.clientHeight}/${scene.fontSize}` : '';
  const imageZoomKey = active && pageReady && flowPage?.imageOnly ? `${book.id}/${book.version}/${book.block ?? 0}/${flowPage.column}/${flowPage.imageIds?.join(',')}/${measuredBox}` : '';
  const zoomed = Boolean(imageZoomKey && imageZoom > 1);
  const canZoom = Boolean(flowPage?.imageIds?.every(id => readyImages.has(id)));
  // 临时缩放只在连续图片页之间传递，不写进持久化的阅读现场。
  function changeImageZoom(zoom: number) {
    setImageZoom(zoom);
    if (zoom !== 1) return;
    const focused = imageZoomStage.current?.contains(document.activeElement) || imageZoomView.current?.focused && document.activeElement === document.body;
    imageZoomView.current = null; pendingImageTurn.current = null;
    if (focused) viewport.current?.focus({ preventScroll: true });
  }
  function changePdfZoom(zoom: number) {
    if (zoom === scene.pdfZoom) return;
    setPdfState(null); clearSelection();
    setScene(s => ({ ...s, pdfZoom: zoom, ...(zoom === 1 ? { pdfScroll: { x: 0, y: 0 } } : {}) }));
  }
  useLayoutEffect(() => {
    const pending = pendingImageTurn.current;
    if (pending && pending.context === imageZoomContext) {
      // 跨块下载和测量期间保留状态；不能用上一块的页面判断新页面的类型。
      if (!pageReady) return;
      const reached = pending.position.chapterId === scene.position.chapterId && pending.position.paragraphId === scene.position.paragraphId && pending.position.offset === scene.position.offset && pending.imageId === (scene.imageId ?? null);
      if (reached) {
        pendingImageTurn.current = null;
        if (!flowPage?.imageOnly) changeImageZoom(1);
        previousImageZoomKey.current = imageZoomKey;
        return;
      }
      if (imageZoomKey === previousImageZoomKey.current) return;
    }
    if (pending || imageZoomKey !== previousImageZoomKey.current) changeImageZoom(1);
    previousImageZoomKey.current = imageZoomKey;
  }, [imageZoomKey, imageZoomContext, pageReady, scene.position, scene.imageId]);
  const currentPageReference = pageReady ? isPdf ? pdfCurrent?.reference ?? null : page?.reference ?? null : null;
  useEffect(() => { if (active && currentPageReference) reportRef.current({ title: book.title, reference: selection?.reference ?? currentPageReference, discussionId: companionId }); else reportRef.current(null); }, [active, book.title, currentPageReference, selection?.reference, companionId]);
  useEffect(() => () => reportRef.current(null), []);
  useEffect(() => {
    if (!positionRequest) return;
    if (positionRequest.version !== book.version) setError('来源版本已失效，未定位到新正文。');
    else locate(positionRequest.position);
  }, [positionRequest?.id]);
  function handover(quote: AssistantBookQuote) {
    if (!assistantQuoteWithinLimit(quote)) { setError('交接超过 4 KiB 引用限制，请缩短选区。'); return; }
    onHandover(quote);
  }
  const bookmarked = page && annotations.records.find(r => r.kind === 'bookmark' && validBookReference(book, r.reference) && (isPdf ? r.reference.start.chapterId === pdfChapters[pdfNumber - 1]?.id : r.reference.imageIds?.some(id => flowPage?.imageIds?.includes(id)) || positionRank(book, r.reference.start) >= positionRank(book, page.start) && positionRank(book, r.reference.start) < positionRank(book, page.end)));
  const disabled = annotations.busy || Boolean(annotations.pending);
  async function openCompanion() {
    setCardOpen(false);
    setCompanionOpen(true); setNotesOpen(false);
    if (companionId) return;
    try {
      const root = await ensureBookCompanion(book.id);
      const all = await listReadingDiscussions(book.id); setDiscussions(all.discussions);
      const restored = all.discussions.find(d => d.sessionId === scene.discussionId);
      const next = restored ?? root;
      setCompanionId(next.sessionId); setScene(s => ({ ...s, discussionId: next.sessionId }));
    }
    catch (e) { setError((e as Error).message); }
  }
  useEffect(() => { if (active && companionOpen && !companionId) void openCompanion(); }, [active, companionOpen]);
  useWorkbenchEvents(event => { if (event.type === 'workbench.connected' || event.type === 'reading.changed' && event.bookId === book.id) void listReadingDiscussions(book.id).then(r => setDiscussions(r.discussions)).catch(e => setError((e as Error).message)); });
  function activateDiscussion(next: import('@multivac/contracts').ReadingDiscussion) {
    setCompanionId(next.sessionId); setCompanionOpen(true); setNotesOpen(false);
    setScene(s => {
      if (s.discussionId === next.sessionId) return s;
      const saved = { ...s.discussionScenes, ...(s.discussionId ? { [s.discussionId]: { quote: s.companionQuote, source: s.companionSource } } : {}) };
      const restored = saved[next.sessionId];
      return { ...s, discussionScenes: saved, discussionId: next.sessionId, companionQuote: restored?.quote ?? null, companionSource: restored?.source ?? null };
    });
  }
  async function returnDiscussion(source: import('@multivac/contracts').ReadingMessageSource) {
    try {
      const all = await listReadingDiscussions(book.id); setDiscussions(all.discussions);
      const target = all.discussions.find(d => d.sessionId === source.sessionId);
      if (!target) throw new Error('来源讨论已失效。');
      activateDiscussion(target); setCardOpen(false); setMessageFocus(s => ({ id: (s?.id ?? 0) + 1, ...source }));
    } catch (e) { setError((e as Error).message); }
  }
  useEffect(() => {
    if (!discussionRequest) return;
    void listReadingDiscussions(book.id).then(all => {
      setDiscussions(all.discussions); const target = all.discussions.find(d => d.sessionId === discussionRequest.sessionId);
      if (target) activateDiscussion(target); else setError('来源讨论已失效。');
    }).catch(e => setError((e as Error).message));
  }, [book.id, discussionRequest?.id]);
  async function deepen(command: import('@multivac/contracts').CreateReadingDiscussion) {
    if (discussionBusy.current) return; discussionBusy.current = true; setDiscussionPending(command);
    try { const next = await createReadingDiscussion(book.id, command); setDiscussions(all => [...all.filter(d => d.sessionId !== next.sessionId), next]); activateDiscussion(next); setDiscussionPending(null); }
    catch (e) { setError((e as Error).message); }
    finally { discussionBusy.current = false; }
  }
  async function deepenSelection(reference: import('@multivac/contracts').BookReference) {
    const root = companionId ? { sessionId: companionId } : await ensureBookCompanion(book.id);
    await deepen({ commandId: newCommandId(), sessionId: `reading-discussion-${newCommandId()}`, parentSessionId: root.sessionId, source: { kind: 'selection', reference } });
  }
  async function editNote(candidate: import('@multivac/contracts').ReadingNoteDraft) {
    noteOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (layout.compact) setScene(s => ({ ...s, pane: 'reader' }));
    if (candidate.id === notes.draft?.id) { setCardOpen(true); return; }
    if (await notes.request(candidate)) setCardOpen(true);
  }
  function newNote(reference?: BookReference) {
    if (!pageReady || !page) return;
    void editNote({ id: newCommandId(), body: '', location: bookLocation(reference ?? page.reference), ...(reference ? { reference } : {}), origin: 'user' });
  }
  function closeNoteCard() {
    setCardOpen(false);
    if (noteOpener.current?.isConnected && noteOpener.current.checkVisibility()) noteOpener.current.focus(); else viewport.current?.focus();
  }
  function capture() { if (flow.current) setSelection(captureBookSelection(book, flow.current)); }
  function clearSelection() { setSelection(null); setMoreAnchor(null); window.getSelection()?.removeAllRanges(); }
  useEffect(() => {
    const changed = () => { const current = window.getSelection(); if (active && current && !current.isCollapsed && current.anchorNode && flow.current?.contains(current.anchorNode)) capture(); };
    document.addEventListener('selectionchange', changed); return () => document.removeEventListener('selectionchange', changed);
  }, [active, book]);
  useEffect(() => {
    try { localStorage.setItem(`multivac.reading.scene.${book.id}`, JSON.stringify(scene)); setError(''); }
    catch { setError('本机无法保存阅读现场。'); }
  }, [book.id, scene]);
  useLayoutEffect(() => {
    if (isPdf || !active || !flow.current || !viewport.current) return;
    let frame = 0; let disposed = false;
    const measure = () => {
      if (disposed || !flow.current || !viewport.current || !viewport.current.clientWidth) return;
      const next = measureReadingPages(book, flow.current, viewport.current.clientWidth);
      measuredBook.current = book;
      setPages(next);
      setMeasuredBox(`${viewport.current.clientWidth}/${viewport.current.clientHeight}/${scene.fontSize}`);
    };
    const schedule = () => { setMeasuredBox(''); cancelAnimationFrame(frame); frame = requestAnimationFrame(measure); };
    const observer = new ResizeObserver(schedule); observer.observe(viewport.current);
    void document.fonts.ready.then(() => { if (!disposed) schedule(); });
    const fontsChanged = () => { changeImageZoom(1); schedule(); };
    document.fonts.addEventListener('loadingdone', fontsChanged); schedule();
    return () => { disposed = true; cancelAnimationFrame(frame); observer.disconnect(); document.fonts.removeEventListener('loadingdone', fontsChanged); };
  }, [book, active, scene.fontSize]);
  async function move(position: BookPosition, remember: boolean, imageId?: string, preserveImageZoom = false) {
    if (!preserveImageZoom) changeImageZoom(1);
    const pending = pendingImageTurn.current;
    if (!await loadPosition(position)) {
      if (preserveImageZoom && pendingImageTurn.current === pending) pendingImageTurn.current = null;
      return;
    }
    if (isPdf && remember) setPdfLocatedPosition(position);
    setScene(s => ({ ...s, position, ...(isPdf ? { pdfPage: pdfChapters.findIndex(c => c.id === position.chapterId) + 1, pdfScroll: { x: 0, y: 0 }, ...(remember ? { pdfReturn: s.pdfReturn ?? { page: pdfNumber, scroll: s.pdfScroll } } : {}) } : {}), imageId: imageId ?? null, ...(remember ? { returnPosition: s.returnPosition ?? s.position, returnImageId: s.returnPosition ? s.returnImageId ?? null : s.imageId ?? null, pane: 'reader' as const } : {}) }));
    setInput(''); clearSelection();
  }
  function prepareImageTurn(position: BookPosition, imageId: string | undefined, preserve: boolean) {
    const stage = imageZoomStage.current;
    if (!preserve || !zoomed || !stage || !flowPage) { changeImageZoom(1); return; }
    // 直接读取当前滚动位置，避免快速翻页时尚未派发的 scroll 事件造成丢失。
    imageZoomView.current = captureReadingImageZoomView(stage, flowPage.imageFrames, imageZoom);
    pendingImageTurn.current = { position, imageId: imageId ?? null, context: imageZoomContext };
  }
  function turn(index: number, preserveImageZoom = true) {
    if (isPdf) {
      if (index < 0 || index >= totalPages) return;
      const chapter = pdfChapters[index]!;
      const first = chapter.paragraphs[0];
      if (index + 1 !== pdfNumber) setPdfState(null);
      setPdfLocatedPosition(null);
      setScene(s => ({ ...s, pdfPage: index + 1, pdfScroll: preserveImageZoom && s.pdfZoom > 1 ? s.pdfScroll : { x: 0, y: 0 }, ...(first ? { position: { chapterId: chapter.id, paragraphId: first.id, offset: 0 } } : {}) }));
      setInput(''); setLocated(null); clearSelection(); return;
    }
    if (!pageReady) return;
    if (book.index && (index < 0 || index >= pages.length)) {
      const targetBlock = (book.block ?? 0) + (index < 0 ? -1 : 1);
      const targetPages = pagination.data?.blocks[targetBlock];
      const target = index < 0 ? targetPages?.at(-1) : targetPages?.[0];
      const next = target?.start ?? blockPosition(book.index, targetBlock, index < 0);
      if (!next) return;
      prepareImageTurn(next, target?.imageIds?.[0], preserveImageZoom);
      void move(next, false, target?.imageIds?.[0], true);
    } else {
      const next = pages[index]; if (!next) return;
      prepareImageTurn(next.start, next.imageIds?.[0], preserveImageZoom && next.imageOnly);
      setScene(s => ({ ...s, position: next.start, imageId: next.imageIds?.[0] ?? null }));
    }
    setInput(''); setLocated(null); clearSelection();
  }
  async function returnToReading() {
    changeImageZoom(1);
    const position = scene.returnPosition;
    if (position && await loadPosition(position)) { setPdfLocatedPosition(null); setScene(s => ({ ...s, position, imageId: s.returnImageId ?? null, returnPosition: null, returnImageId: null, ...(isPdf ? { pdfPage: s.pdfReturn?.page ?? pdfChapters.findIndex(c => c.id === position.chapterId) + 1, pdfScroll: s.pdfReturn?.scroll ?? { x: 0, y: 0 }, pdfReturn: null } : {}) })); setLocated(null); }
  }
  function toggleBookmark() {
    if (!pageReady || !page || disabled) return;
    void annotations.execute(bookmarked ? { commandId: newCommandId(), id: bookmarked.id, expectedRevision: bookmarked.revision, action: 'delete', kind: 'bookmark' } : { commandId: newCommandId(), id: newCommandId(), expectedRevision: 0, action: 'save', kind: 'bookmark', reference: page.reference });
  }
  function locate(position: BookPosition) { if (positionRank(book, position) < 0) { setError('原位置已失效。'); return; } void move(position, true); }
  function locateNote(note: ReadingNoteDraft) {
    if (note.reference) locateReference(note.reference);
    else {
      const location = readingNoteLocation(note);
      if (location.bookId !== book.id || location.version !== book.version) { setError('原位置已失效，笔记仍保留。'); return; }
      setLocated(null);
      if (positionRank(book, location.position) < 0) setError('原位置已失效，笔记仍保留。');
      else void move(location.position, true, location.imageId);
    }
  }
  function locateReference(reference: BookReference) { if (validBookReference(book, reference)) { void move(reference.start, true, reference.imageIds?.[0]); setLocated(reference); } else setError('原位置已失效，摘录仍保留。'); }
  // 同一排版页可以跨章，标题与目录都跟随阅读位置，翻页才以新页的起点定位。
  const currentChapterTitle = !flowPage ? '' : book.chapters.find(c => c.id === scene.position.chapterId)?.title ?? '';
  const progressPercent = totalPages > 0 && pageNumber > 0 ? Math.min(100, Math.max(0, Math.round((pageNumber / totalPages) * 100))) : 0;
  return <section ref={root} className="reading-reader" data-compact={layout.compact} onKeyDown={event => {
    if (event.key === 'Escape' && fontOpen) { event.preventDefault(); event.stopPropagation(); setFontOpen(false); fontButton.current?.focus(); return; }
    if (event.key === 'Escape' && moreAnchor) { event.preventDefault(); event.stopPropagation(); setMoreAnchor(null); moreAnchor.focus(); return; }
    if (event.key === 'Escape' && cardOpen) { event.stopPropagation(); closeNoteCard(); return; }
    if (event.key === 'Escape' && selection) { event.stopPropagation(); clearSelection(); viewport.current?.focus(); return; }
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.target instanceof HTMLElement && event.target.closest('input,textarea,button,select,[contenteditable=true],[role=button]')) return;
    if (event.key === 'Escape' && layout.compact && scene.pane !== 'reader') { event.preventDefault(); event.stopPropagation(); returnReader(scene.pane === 'navigation' ? 'left' : 'right'); return; }
    if (window.getSelection()?.toString()) return;
    const direction = ['ArrowLeft', 'PageUp'].includes(event.key) ? -1 : ['ArrowRight', 'PageDown'].includes(event.key) ? 1 : 0;
    if (direction) { event.preventDefault(); if (isPdf || pageReady) turn(pageIndex + direction); }
  }}>
    <header className="reading-toolbar">
      <div className="reading-book-heading">
        <Tooltip content={layout.left ? '收起阅读导航' : '展开阅读导航'}><button ref={navigationButton} className="reading-icon" aria-label="阅读导航" aria-expanded={layout.left} aria-pressed={layout.left} onClick={toggleNavigation}><PanelLeft size={15} strokeWidth={1.75} /></button></Tooltip>
        <h2 title={book.title}>{book.title}</h2>
        {currentChapterTitle && !layout.compact && <>
          <span className="reading-heading-sep" aria-hidden="true">/</span>
          <span className="reading-heading-chapter" title={currentChapterTitle}>{currentChapterTitle}</span>
        </>}
      </div>
      <div className="reading-tools">
        {imageZoomKey && <ReadingImageZoomControls zoom={imageZoom} disabled={!canZoom} change={changeImageZoom} />}
        {isPdf && <ReadingImageZoomControls label="PDF 原页" zoom={scene.pdfZoom} disabled={!pdfCurrent?.painted} change={changePdfZoom} />}
        {!isPdf && <Tooltip content="阅读字号"><button ref={fontButton} className="reading-tool reading-font-button" aria-label="字号" aria-expanded={fontOpen} aria-haspopup="dialog" onClick={() => { setFontOpen(v => !v); setCardOpen(false); clearSelection(); }}>Aa</button></Tooltip>}
        <Tooltip content={bookmarked ? '取消当前页书签' : '添加当前页书签'}><button className={`reading-icon${bookmarked ? ' bookmarked' : ''}`} aria-label="当前页书签" aria-pressed={Boolean(bookmarked)} disabled={!pageReady || !page || disabled} onClick={toggleBookmark}><Bookmark size={15} strokeWidth={1.75} fill={bookmarked ? 'currentColor' : 'none'} /></button></Tooltip>
        <Tooltip content={notes.draft ? '继续阅读笔记草稿' : '为当前页写笔记'}><button className="reading-icon" aria-label="为当前页写笔记" disabled={!pageReady || !page || !notes.loaded || notes.busy} onClick={() => notes.draft ? void editNote(notes.draft) : newNote()}><Pencil size={15} strokeWidth={1.75} />{notes.draft && <i className="reading-draft-dot" />}</button></Tooltip>
        <span className="reading-tools-sep" aria-hidden="true" />
        <div className="reading-panel-switch" role="group" aria-label="阅读辅助面板">
          <button ref={rightButton} className="reading-tool" aria-label="书伴" aria-expanded={layout.right && companionOpen} onClick={() => layout.right && companionOpen ? setCompanionOpen(false) : void openCompanion()}><MessageSquare size={14} strokeWidth={1.75} /><span>书伴</span></button>
          <Tooltip content={notes.draft ? '阅读笔记，有未保存草稿' : '阅读笔记'}><button className="reading-tool" aria-label="阅读笔记" aria-expanded={layout.right && notesOpen} onClick={() => { setNotesOpen(!(layout.right && notesOpen)); setCompanionOpen(false); clearSelection(); setCardOpen(false); }}><Pencil size={14} strokeWidth={1.75} /><span>笔记</span>{notes.draft && <i className="reading-draft-dot" />}</button></Tooltip>
        </div>
      </div>
      {fontOpen && !isPdf && <div {...fontFloating} className="reading-font-popover" role="dialog" aria-label="字号设置">
        <div className="reading-font-popover-head">
          <span>正文字号</span>
          <strong>{scene.fontSize}px</strong>
          <Tooltip content="关闭字号设置"><button className="reading-icon" aria-label="关闭字号设置" onClick={() => { setFontOpen(false); fontButton.current?.focus(); }}><X size={14} /></button></Tooltip>
        </div>
        <div className="reading-font-popover-controls">
          <button type="button" className="reading-font-step" aria-label="减小字号" disabled={scene.fontSize <= 14} onClick={() => stepFontSize(-2)}>A-</button>
          <input autoFocus aria-label="字号" type="range" min={14} max={32} step={2} value={scene.fontSize} onChange={event => setScene(s => ({ ...s, fontSize: Number(event.target.value) }))} />
          <button type="button" className="reading-font-step" aria-label="增大字号" disabled={scene.fontSize >= 32} onClick={() => stepFontSize(2)}>A+</button>
        </div>
      </div>}
    </header>
    {discussionPending && <button className="reading-retry" onClick={() => void deepen(discussionPending)}>重试创建原讨论</button>}
    <div className="reading-reader-body">
      <aside className="reading-left-pane" hidden={!layout.left} aria-label="阅读导航">
        <header className="reading-left-head">
          <ReadingTabs label="导航视图" value={scene.navigationTab} tabs={[{ id: 'shelf', label: '书架' }, { id: 'toc', label: '目录' }, { id: 'bookmarks', label: '书签' }]} change={navigationTab => setScene(s => ({ ...s, navigationTab, lastSide: 'left' }))} />
          {(scene.navigationTab === 'shelf' || layout.compact) && <div className="reading-pane-actions">{scene.navigationTab === 'shelf' && shelfActions}{layout.compact && <Tooltip content="返回正文"><button className="reading-icon" aria-label="返回正文" onClick={() => returnReader('left')}><ArrowLeft size={16} /></button></Tooltip>}</div>}
        </header>
        <div className="reading-library reading-navigation-shelf" hidden={scene.navigationTab !== 'shelf'}>{shelf}</div>
        <ScrollArea className="reading-toc-scroll" hidden={scene.navigationTab !== 'toc'} fade>
          <nav className="reading-toc" aria-label="目录"><ReadingToc book={book} position={scene.position} locate={position => { setCardOpen(false); locate(position); }} /></nav>
        </ScrollArea>
        <ScrollArea hidden={scene.navigationTab !== 'bookmarks'} className="reading-navigation-records" fade>
          <ReadingAnnotations mode="bookmark" book={book} records={annotations.records} disabled={disabled} execute={c => void annotations.execute(c)} locate={locateReference} />
        </ScrollArea>
      </aside>
      <div className="reading-page-main" hidden={!layout.reader}>
        {scene.returnPosition && <div className="reading-return-bar">
          <button className="reading-tool" aria-label="返回阅读处" onClick={() => void returnToReading()}><ArrowLeft size={14} strokeWidth={1.75} /><span>返回阅读处</span></button>
          <Tooltip content="关闭返回提示"><button className="reading-icon" aria-label="关闭返回提示" onClick={() => { setScene(s => ({ ...s, returnPosition: null, returnImageId: null, pdfReturn: null })); setPdfLocatedPosition(null); setLocated(null); }}><X size={14} /></button></Tooltip>
        </div>}
        {isPdf ? <ReadingPdfPage book={book} number={pdfNumber} zoom={scene.pdfZoom} active={active} records={annotations.records} notes={notes.state.notes} located={located} locatePosition={pdfLocatedPosition} scroll={scene.pdfScroll} onScroll={pdfScroll => setScene(s => ({ ...s, pdfScroll }))} onState={setPdfState} onSelection={setSelection} onZoom={changePdfZoom} onNote={id => { const note = notes.state.notes.find(n => n.id === id); if (note) void editNote(noteDraft(note)); }} /> : <div ref={viewport} className="reading-page-viewport" tabIndex={0} aria-label="书籍正文" onPointerDown={() => { setSelection(null); setMoreAnchor(null); }}>
          <div ref={flow} className="reading-flow" aria-hidden={zoomed || undefined} inert={zoomed} style={{ fontSize: scene.fontSize, visibility: zoomed ? 'hidden' : undefined, transform: `translateX(-${(flowPage?.column ?? pageIndex) * (viewport.current?.clientWidth ?? 0)}px)` }}>
            {book.chapters.filter(c => c.paragraphs.length).map(c => <section className="reading-flow-chapter" key={c.id}>{c.paragraphs.map(p => {
              const parts = highlighted.get(p.id)!;
              const relatedIds = [...new Set([...parts.flatMap(part => part.noteIds), ...notes.state.notes.filter(note => {
                const location = readingNoteLocation(note);
                return location.bookId === book.id && location.version === book.version && location.position.chapterId === c.id && location.position.paragraphId === p.id && positionRank(book, location.position) >= 0;
              }).map(note => note.id)])];
              const viewNotes = (ids: string[]) => { const note = notes.state.notes.find(n => ids.includes(n.id)); if (note) void editNote(noteDraft(note)); };
              return <p key={p.id} data-paragraph={p.id} data-chapter={c.id}><ReadingParagraphContent bookId={book.id} chapterId={c.id} paragraph={p} onImageReady={imageReady} eagerImageIds={active ? flowPage?.imageIds ?? [] : []} renderText={(start, end) => parts.filter(part => part.start < end && part.start + part.text.length > start).map(original => {
                const from = Math.max(start, original.start), to = Math.min(end, original.start + original.text.length);
                const part = { ...original, start: from, text: p.text.slice(from, to) };
                return part.marked || part.noteIds.length || part.located ? <mark key={part.start} className={part.located ? 'reading-located' : part.noteIds.length ? 'reading-note-mark' : ''} role={part.noteIds.length ? 'button' : undefined} tabIndex={part.noteIds.length ? 0 : undefined} title={part.noteIds.length ? '查看关联笔记' : '正文划线'} onClick={part.noteIds.length ? () => { if (!window.getSelection()?.toString()) viewNotes(part.noteIds); } : undefined} onKeyDown={part.noteIds.length ? event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); viewNotes(part.noteIds); } } : undefined}>{part.text}</mark> : <span key={part.start}>{part.text}</span>;
              })} />{relatedIds.length > 0 && <Tooltip content="查看此处笔记"><button className="reading-margin-note" aria-label="查看此处笔记" onClick={() => viewNotes(relatedIds)}><Pencil size={12} /></button></Tooltip>}</p>;
            })}</section>)}
          </div>
          {zoomed && flowPage && <ReadingImageZoom key={imageZoomKey} stage={imageZoomStage} initialView={imageZoomView.current} bookId={book.id} frames={flowPage.imageFrames} images={images} width={viewport.current?.clientWidth ?? 0} height={viewport.current?.clientHeight ?? 0} zoom={imageZoom} reset={() => changeImageZoom(1)} />}
        </div>}
        <footer className="reading-pagination">
          <div className="reading-progress-track" aria-hidden="true"><div className="reading-progress-fill" style={{ width: `${progressPercent}%` }} /></div>
          <button className="reading-tool reading-page-turn" aria-label="上一页" disabled={isPdf ? pdfNumber <= 1 : !pageReady || pageIndex === 0 && !(book.block ?? 0)} onClick={() => turn(pageIndex - 1)}><ChevronLeft size={15} strokeWidth={1.75} /><span>上一页</span></button>
          {pagination.ready ? <form onSubmit={event => { event.preventDefault(); jump(); }}><input aria-label="页码" inputMode="numeric" style={{ width: `${Math.max(2, String(input || pageNumber).length + 1)}ch` }} value={input || String(pageNumber)} disabled={!isPdf && !pageReady} onChange={event => setInput(event.target.value)} onFocus={event => event.target.select()} onBlur={() => { if (input && input !== String(pageNumber)) jump(); else setInput(''); }} /><span>/ {totalPages || '…'}</span></form> : <span className="reading-pagination-loading" role="status">{pagination.error ? '分页未完成' : `正在排版… ${pagination.progress}%`}</span>}
          <button className="reading-tool reading-page-turn" aria-label="下一页" disabled={isPdf ? pdfNumber >= totalPages : !pageReady || pageIndex === pages.length - 1 && (book.block ?? 0) >= (book.index?.blockCount ?? 1) - 1} onClick={() => turn(pageIndex + 1)}><span>下一页</span><ChevronRight size={15} strokeWidth={1.75} /></button>
        </footer>
      </div>
      <aside className="reading-right-pane" hidden={!layout.right} aria-label="阅读辅助面板">
        <header><h3>{scene.right.tab === 'companion' ? <MessageSquare size={14} strokeWidth={1.75} /> : <Pencil size={14} strokeWidth={1.75} />}{scene.right.tab === 'companion' ? '书伴' : '阅读笔记'}</h3><Tooltip content={layout.compact ? '返回正文' : '收起辅助面板'}><button className="reading-icon" aria-label={layout.compact ? '返回正文' : '收起辅助面板'} onClick={() => returnReader('right')}>{layout.compact ? <ArrowLeft size={15} /> : <X size={15} />}</button></Tooltip></header>
        <div className="reading-right-view" hidden={scene.right.tab !== 'notes'}>
          <div className="reading-records-toolbar"><ReadingTabs label="记录类型" value={scene.notesSection} tabs={[{ id: 'notes', label: `笔记 ${notes.state.notes.length}` }, { id: 'highlights', label: `划线 ${annotations.records.filter(r => r.kind === 'highlight').length}` }]} change={notesSection => setScene(s => ({ ...s, notesSection }))} />{scene.notesSection === 'notes' && <Tooltip content="新建阅读笔记"><button className="reading-icon" aria-label="新建阅读笔记" disabled={!pageReady || !page || !notes.loaded || notes.busy} onClick={() => newNote()}><Plus size={15} /></button></Tooltip>}</div>
          <ScrollArea hidden={scene.notesSection !== 'notes'} className="reading-record-view" fade><ReadingNotesPanel book={book} pageReference={currentPageReference} notes={notes} locate={locateNote} edit={candidate => void editNote(candidate)} /></ScrollArea>
          <ScrollArea hidden={scene.notesSection !== 'highlights'} className="reading-record-view" fade><ReadingAnnotations mode="highlight" book={book} pageReference={currentPageReference} records={annotations.records} disabled={disabled} noteDisabled={!pageReady || !notes.loaded || notes.busy} execute={c => void annotations.execute(c)} locate={locateReference} onNote={newNote} removedHighlight={annotations.removedHighlight} onUndo={annotations.undoRemove} onDismissUndo={annotations.dismissUndo} /></ScrollArea>
        </div>
        {companionId && <div className="reading-companion-container" hidden={scene.right.tab !== 'companion'}><ReadingCompanion adjacentPages={{ previous: adjacentPage(-1), next: adjacentPage(1) }} onManageModels={narrow ? undefined : onManageModels} key={companionId} visible={active && layout.right && companionOpen} referenceKind={companionQuote ? scene.companionSource ? 'follow-up' : 'selection' : discussion?.reference ? 'discussion' : 'current-page'} book={book} sessionId={companionId} discussion={discussion} discussions={discussions} messageFocus={messageFocus?.sessionId === companionId ? messageFocus : null} reference={companionQuote ?? discussion?.reference ?? currentPageReference} pageReference={currentPageReference} sourceMessage={scene.companionSource} onActivate={activateDiscussion} onClearQuote={() => setScene(s => ({ ...s, companionQuote: null, companionSource: null }))} onLocate={locateReference} /></div>}
      </aside>
    </div>
    <div className="reading-status" role="status" aria-live="polite">{error || notes.error || annotations.error || (loadingContent ? <span className="loading-reveal">正在读取正文…</span> : '')}</div>
    {pagination.error && <div className="reading-pagination-error" role="alert">{pagination.error}<button className="reading-command" onClick={pagination.retry}>重试排版</button></div>}
    {annotations.pending && annotations.error && <button className="reading-retry" onClick={() => void annotations.execute(annotations.pending!)}>重试原标注命令</button>}
    {selection && <div {...selectionFloating} className="reading-selection-toolbar" role="toolbar" aria-label="选区操作" onPointerDown={event => { if (event.pointerType === 'mouse') event.preventDefault(); }}>
      <button className="reading-sel-action" aria-label="问书伴" onClick={() => { setCompanionQuote(selection.reference); clearSelection(); void openCompanion(); }}><MessageSquare size={14} strokeWidth={1.75} />问书伴</button>
      <button className="reading-sel-action" aria-label="划线" disabled={disabled} onClick={() => { void annotations.execute({ commandId: newCommandId(), id: newCommandId(), expectedRevision: 0, action: 'save', kind: 'highlight', reference: selection.reference }); clearSelection(); }}><Highlighter size={14} strokeWidth={1.75} />划线</button>
      <button className="reading-sel-action" aria-label="写笔记" disabled={!notes.loaded || notes.busy} onClick={() => { newNote(selection.reference); clearSelection(); }}><Pencil size={14} strokeWidth={1.75} />写笔记</button>
      <span className="reading-sel-divider" aria-hidden="true" />
      <Tooltip content="更多选区操作"><button className="reading-icon" aria-label="更多选区操作" aria-haspopup="menu" aria-expanded={Boolean(moreAnchor)} onClick={event => setMoreAnchor(event.currentTarget)}><MoreHorizontal size={14} strokeWidth={1.75} /></button></Tooltip>
      <Tooltip content="清除选区"><button className="reading-icon" aria-label="清除选区" onClick={clearSelection}><X size={14} strokeWidth={1.75} /></button></Tooltip>
    </div>}
    {selection && moreAnchor && <ReadingActionsMenu root={root} anchor={moreAnchor} close={() => setMoreAnchor(null)} label="选区更多操作" actions={[
      { label: '单独讨论选区', run: () => { void deepenSelection(selection.reference).catch(e => setError((e as Error).message)); clearSelection(); } },
      { label: '交给 Multivac', run: () => { handover({ sourceKind: 'book', sourceBook: selection.reference, text: selection.reference.text, sourceTitle: book.title }); clearSelection(); } },
    ]} />}
    {cardOpen && <ReadingNoteCard root={root} book={book} pageReference={currentPageReference} notes={notes} edit={candidate => void editNote(candidate)} returnDiscussion={source => void returnDiscussion(source)} close={closeNoteCard} locate={locateNote} handover={note => handover({ sourceKind: 'book', sourceBook: note.reference ?? readingNoteLocation(note), sourceNote: { id: note.id, revision: note.revision }, text: note.body, sourceTitle: book.title })} />}
  </section>;
}
