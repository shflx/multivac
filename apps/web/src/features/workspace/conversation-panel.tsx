import { sameDirectory } from '../projects/project-directories.js';
import { Archive, ArrowLeft, ChevronDown, CircleAlert, FileText, GitCompare, FolderInput, Layers3, MoreHorizontal, RotateCcw, ShieldCheck, Quote, X } from 'lucide-react';
import { MultivacIcon } from '../../components/multivac-icon.js';
import { Tooltip } from '../../components/tooltip.js';
import { createPortal } from 'react-dom';
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type SyntheticEvent } from 'react';
import type { AssistantQuote, CurrentFileReading, SessionFileReference, WorkingDirectory, WorkspaceSession } from '@multivac/contracts';
import { useSessionResetAvailability } from './session-reset.js';
import { AssistantView } from '../assistant/assistant-view.js';
import { ObjectLink } from '../assistant/object-links.js';
import { useMarkSessionViewed } from '../assistant/session-read.js';
import { SessionAuthorizationsDialog } from '../authorizations/session-authorizations-dialog.js';
import { SessionDirectory } from './session-directory.js';
import { GitBrowser } from './git-browser.js';
import { FileBrowser } from './file-browser.js';
import { useReadingScene, type UpdateReading } from './use-reading-scene.js';
import { openReferencedReading } from './reading-scene.js';
import { fileLineRangeError } from './file-preview.js';
import { isFilePreviewUnavailable, readSessionFile } from '../../data/session-files-api.js';
import { assistantQuoteWithinLimit } from '@multivac/contracts';
import type { FileSelection } from './file-selection.js';
import { ToolReviewMenuItem, ToolReviewStatus, editableToolReview, type ToolReviewModelState } from './tool-auto-review.js';

interface ConversationPanelProps {
  allowGit?: boolean;
  sessionId: string;
  workspaceId: string;
  projectId?: string | null;
  onReadingFocus: (reading: CurrentFileReading | null) => void;
  title: string;
  /** 会话的工作目录，取自会话记录；会话列表尚未读到时为空。 */
  workingDirectory: WorkingDirectory | null;
  /** 当前项目工作区主目录：与本会话目录一致时由顶栏面包屑承接，栏内不再重复展示。 */
  workspaceDirectoryPath?: string | null;
  /** 工作区是否可见。 */
  visible: boolean;
  /** 是否为当前会话（焦点高亮，接住焦点）。 */
  current: boolean;
  /**
   * 成为当前会话时是否接住焦点，缺省为是。当前会话由别处（其他窗口、Multivac）改变时为否：
   * 高亮随之变化，但不把焦点从用户正在操作的地方抢走。
   */
  claimFocus?: boolean;
  /**
   * 请求把焦点交给输入区（“在工作区打开”这个会话时）；从 1 起递增，每个新值是一次新的请求。
   * 会话本来就是当前会话时，成为当前会话不会再次接住焦点，打开时靠它交出焦点。
   */
  focusRequest?: number;
  draftCursorAtEnd?: boolean;
  /** 是否处于聚焦模式。 */
  focused: boolean;
  /** 并排时所在栏位（如“第 2 栏”），与会话列表中的栏位对应；聚焦时为空。 */
  slotLabel?: string;
  /** 并排时非当前会话的输入区收成一行入口。 */
  collapseComposer: boolean;
  onActivate: () => void;
  onFocusMode: () => void;
  onReturnToParallel: () => void;
  /** 任务会话所属任务：任务视图独占显示，返回保留的工作区现场；对话按任务会话三方呈现。 */
  taskId?: string | null;
  onManageModels: () => void;
  /** 把选中内容连同本会话交给 Multivac 侧栏。 */
  onHandToMultivac?: (quote: AssistantQuote) => void;
  /** 基于选中内容深入一层，新建子会话。 */
  onDrillDown?: (quote: AssistantQuote) => void;
  /** 栈式路径：从顶层会话到本会话的名称；顶层会话只有自身。 */
  stackPath?: readonly string[];
  /** 深入时在父会话中选中的内容；顶层会话没有。 */
  originText?: string | null;
  /** 返回父会话并归档本会话；顶层会话没有。 */
  onBackToParent?: () => void;
  /** 标题栏菜单的“归入项目…”：打开归入项目的确认卡。 */
  onMoveToProject?: () => void;
  /** 标题栏菜单的“归档”：经确认卡归档。 */
  onArchive?: () => void;
  /** 标题栏菜单的“重置会话…”：经确认卡重置；resetSession 是会话记录，据此判断入口是否可用。 */
  onReset?: () => void;
  /** 会话记录：重置入口的可用性与工具自动审核开关都据此呈现。 */
  resetSession?: WorkspaceSession | null;
  /** 工具审核模型是否已在偏好中配置；用于开启自动审核时提示去配置。 */
  toolReviewModel?: ToolReviewModelState;
}

/**
 * 折叠输入区里的运行状态条（含停止按钮）与就地授权卡操作的是该会话本身，不应顺带把会话切为当前：
 * 否则输入区会在按下时展开，状态条的停止按钮随之卸载、授权卡的按钮被挤开，点击落空。
 */
function activates(event: SyntheticEvent): boolean {
  return !(event.target instanceof Element &&
    event.target.closest('.assistant-composer.collapsed .run-status, .authorization-card'));
}

/**
 * 工作区中的一个会话面板：标题栏（栈式路径、标题、工作目录）加上该会话的完整对话呈现。
 * 消息、Markdown、运行轨迹、工具记录与输入区都复用 Multivac 首页的组件。
 */
export function ConversationPanel({
  allowGit = false, sessionId, workspaceId, projectId = null, onReadingFocus, title, workingDirectory, workspaceDirectoryPath = null, visible, current, claimFocus = true, focusRequest, draftCursorAtEnd, focused, slotLabel = '', collapseComposer,
  onActivate, onFocusMode, onReturnToParallel, onManageModels, onHandToMultivac, onDrillDown,
  stackPath = [], originText = null, onBackToParent, onMoveToProject, onArchive, onReset, resetSession = null, taskId = null, toolReviewModel = null,
}: ConversationPanelProps) {
  const taskView = Boolean(taskId);
  // 任务会话的审核由所属任务控制，这里不呈现会话开关与标识。
  const reviewSession = taskView ? null : resetSession;
  const showDirectory = Boolean(workingDirectory) && (!workspaceDirectoryPath || !sameDirectory(workingDirectory!.path, workspaceDirectoryPath));
  const showAutoReview = Boolean(reviewSession?.toolAutoReview?.enabled && editableToolReview(reviewSession));
  const onHeaderDoubleClick = (event: MouseEvent<HTMLElement>) => {
    if (taskView) return;
    if (event.target instanceof Element && event.target.closest('button, a, input, [role="menu"], [role="dialog"]')) return;
    if (focused) onReturnToParallel();
    else onFocusMode();
  };
  const [scene, updateReading] = useReadingScene(workspaceId, sessionId, workingDirectory?.path ?? '');
  const { files: reading, slot, root } = scene;
  const filesOpen = slot.kind === 'files';
  const gitOpen = allowGit && slot.kind === 'git';
  const readingView = slot.kind === 'closed' ? 'auto' : slot.view;
  const [canSplit, setCanSplit] = useState(false);
  const [fileOpenError, setFileOpenError] = useState('');
  const [fileSelection, setFileSelection] = useState<FileSelection | null>(null);
  const fileSelectionRef = useRef(fileSelection);
  fileSelectionRef.current = fileSelection;
  const [incomingQuote, setIncomingQuote] = useState<{ id: number; quote: AssistantQuote } | null>(null);
  const incomingQuoteId = useRef(0);
  // 并排切到聚焦可能重建面板，新目录视口从已恢复的选中项开始定位。
  const [reveal, setReveal] = useState<Pick<SessionFileReference, 'root' | 'path'> | null>(() =>
    filesOpen && reading.position.path ? { root, path: reading.position.path } : null);
  const fileOpenRequest = useRef(0);
  const fileOpenAbort = useRef<AbortController | null>(null);
  const setReadingView = (view: typeof readingView) => {
    fileOpenAbort.current?.abort();
    updateReading(s => s.slot.kind === 'closed' ? s : { ...s, slot: { ...s.slot, view } });
  };
  // 浏览导航是更新的用户意图；旧文件校验结束后不得再把现场切回去。
  const switchSlot = (kind: 'files' | 'git' | 'closed') => {
    fileOpenAbort.current?.abort(); ++fileOpenRequest.current;
    fileSelectionRef.current?.clear(); setFileSelection(null); setFileOpenError('');
    updateReading(s => ({ ...s, slot: kind === 'closed' ? { kind } : { kind, view: 'auto' } }));
    if (kind !== 'closed') onFocusMode();
  };
  const setReading: UpdateReading = change => updateReading(s => {
    const next = change(s.files);
    if (next.position.path !== s.files.position.path || next.history !== s.files.history || next.future !== s.files.future || next.chooser !== s.files.chooser) fileOpenAbort.current?.abort();
    return { ...s, files: next };
  });
  useEffect(() => () => { fileOpenAbort.current?.abort(); }, [sessionId, workingDirectory?.path, focused, visible]);
  useEffect(() => { setFileOpenError(''); }, [sessionId, workingDirectory?.path]);
  const panelRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    let width = panel.clientWidth;
    const observer = new ResizeObserver(() => {
      if (width !== panel.clientWidth) { fileSelectionRef.current?.clear(); setFileSelection(null); width = panel.clientWidth; }
      setCanSplit(panel.clientWidth >= 780);
    });
    observer.observe(panel);
    return () => observer.disconnect();
  }, []);
  const browserVisible = (filesOpen || gitOpen) && focused;
  const discussionHidden = browserVisible && readingView !== 'discussion' && (readingView === 'original' || !canSplit);
  useMarkSessionViewed(sessionId, visible && current && !discussionHidden, panelRef);
  const reportReading = (focus: 'file' | 'discussion') => onReadingFocus(filesOpen && browserVisible && reading.position.path ? { sessionId, root, path: reading.position.path, focus, ...(reading.position.line ? { line: reading.position.line } : {}), ...(reading.position.endLine ? { endLine: reading.position.endLine } : {}), ...(reading.position.section ? { section: reading.position.section } : {}) } : null);
  useEffect(() => { if (current && visible) reportReading(browserVisible && readingView !== 'discussion' ? 'file' : 'discussion'); }, [current, visible, filesOpen, browserVisible, readingView, reading.position.path, reading.position.line, reading.position.endLine, reading.position.section]);
  useEffect(() => {
    fileSelection?.clear(); setFileSelection(null);
  }, [focused, slot.kind, readingView, reading.position.path, reading.chooser, reading.directoryOpen, reading.position.findOpen, canSplit, visible]);
  const useFileSelection = (action: 'quote' | 'drill' | 'hand') => {
    if (!fileSelection) return;
    if (!assistantQuoteWithinLimit(fileSelection.quote)) { setFileOpenError('引用超过 4 KiB UTF-8 上限，请缩短选区后重试。'); return; }
    setFileOpenError('');
    const quote = { ...fileSelection.quote, sourceTitle: title };
    fileSelection.clear(); setFileSelection(null);
    if (action === 'quote') {
      setIncomingQuote({ id: ++incomingQuoteId.current, quote });
      setReadingView(canSplit ? 'auto' : 'discussion');
    } else if (action === 'drill') onDrillDown?.(quote);
    else onHandToMultivac?.(quote);
  };
  const openOriginal = async (reference: SessionFileReference) => {
    fileOpenAbort.current?.abort();
    const abort = new AbortController();
    fileOpenAbort.current = abort;
    const request = ++fileOpenRequest.current;
    setFileOpenError('');
    try {
      if (!workingDirectory || reference.root !== workingDirectory.path) throw new Error('来源工作目录已变化，无法打开此文件引用。');
      const content = await readSessionFile(sessionId, reference.path, reference.root, abort.signal).catch((error: unknown) => {
        if (isFilePreviewUnavailable(error)) return null;
        throw error;
      });
      const locationError = content && fileLineRangeError(content.text, reference);
      if (locationError) throw new Error(locationError);
      if (abort.signal.aborted || request !== fileOpenRequest.current) return;
      setReveal({ root, path: reference.path });
      updateReading(s => ({ ...s, slot: { kind: 'files', view: 'auto' }, files: openReferencedReading(s.files, reference) }));
      onFocusMode();
    } catch (reason) { if (!abort.signal.aborted && request === fileOpenRequest.current) setFileOpenError(reason instanceof Error ? reason.message : '无法打开原文。'); }
  };
  return (
    <section
      ref={panelRef}
      className={['conversation-panel', current ? 'active' : '', focused ? 'focused' : ''].filter(Boolean).join(' ')}
      aria-label={title}
      data-session-id={sessionId}
      onPointerDownCapture={(event) => { if (activates(event)) onActivate(); reportReading(event.target instanceof Element && event.target.closest('.conversation-original') ? 'file' : 'discussion'); }}
      onFocusCapture={(event) => { if (activates(event)) onActivate(); reportReading(event.target instanceof Element && event.target.closest('.conversation-original') ? 'file' : 'discussion'); }}
    >
      <div className={`discussion-surface ${browserVisible && readingView !== 'discussion' && !discussionHidden ? 'has-reading' : ''}`}>
      <div className="conversation-discussion" hidden={discussionHidden}>
      <header
        className="conversation-header"
        onDoubleClick={onHeaderDoubleClick}
        title={taskView ? undefined : focused ? '双击返回并排' : '双击放大会话'}
      >
        <div className="conversation-title">
          {onBackToParent && (
            <Tooltip content="返回父会话，并归档本会话">
              <button
                type="button"
                className="icon-button"
                aria-label="返回父会话并归档本会话"
                onClick={onBackToParent}
              >
                <ArrowLeft aria-hidden="true" />
              </button>
            </Tooltip>
          )}
          <div>
            {stackPath.length > 1 && (
              <div className="conversation-path" title={stackPath.join(' / ')}>
                栈式路径 · {stackPath.join(' / ')}
              </div>
            )}
            <div className="conversation-name">
              {taskView && <span className="slot-tag task-slot">{taskId ? <ObjectLink target={{ kind: 'task', id: taskId }}>任务会话</ObjectLink> : '任务会话'}</span>}
              {slotLabel && <span className="slot-tag" aria-label={`第 ${slotLabel} 栏`} title={`第 ${slotLabel} 栏`}>{slotLabel}</span>}
              <h2 title={title}>{title}</h2>
              {(showDirectory || originText) && (
                <div className="session-meta">
                  {showDirectory && workingDirectory && <>
                    <span className="session-meta-sep" aria-hidden="true">·</span>
                    <SessionDirectory sessionId={sessionId} directory={workingDirectory} />
                  </>}
                  {originText && <>
                    <span className="session-meta-sep" aria-hidden="true">·</span>
                    <StackOriginPopover originText={originText} visible={visible} />
                  </>}
                </div>
              )}
            </div>
          </div>
        </div>
        <div className="conversation-tools">
          {showAutoReview && reviewSession && (
            <ToolReviewStatus session={reviewSession} modelConfigured={toolReviewModel} />
          )}
          {workingDirectory && (
            <Tooltip content={filesOpen && browserVisible && readingView === 'discussion' ? '返回原文' : '查看文件'}>
              <button type="button" className="icon-button" aria-label={filesOpen && browserVisible && readingView === 'discussion' ? '返回原文' : '查看文件'} onClick={() => switchSlot('files')}>
                <FileText />
              </button>
            </Tooltip>
          )}
          {allowGit && workingDirectory && <Tooltip content={gitOpen ? '返回改动' : '查看改动'}>
            <button type="button" className="icon-button" aria-label={gitOpen ? '返回改动' : '查看改动'} onClick={() => switchSlot('git')}><GitCompare /></button>
          </Tooltip>}
          {(onMoveToProject || onArchive) && (
            <SessionTitleMenu
              sessionId={sessionId}
              visible={visible}
              title={title}
              {...(onMoveToProject ? { onMoveToProject } : {})}
              {...(onArchive ? { onArchive } : {})}
              {...(onReset ? { onReset, resetSession } : {})}
              toolReviewSession={reviewSession}
              toolReviewModel={toolReviewModel}
            />
          )}
          {focused && taskView && (
            <button type="button" className="return-parallel" onClick={onReturnToParallel}>
              <ArrowLeft aria-hidden="true" />
              返回工作区
            </button>
          )}
        </div>
      </header>
      {fileOpenError && !gitOpen && (
        <div className="conversation-file-notice" role="alert">
          <CircleAlert aria-hidden="true" />
          <span>{fileOpenError}</span>
          <Tooltip content="关闭提示">
            <button type="button" className="icon-button" aria-label="关闭提示" onClick={() => setFileOpenError('')}>
              <X aria-hidden="true" />
            </button>
          </Tooltip>
        </div>
      )}
      <AssistantView
        allowAgentSelection={!taskView}
        allowSpeechInput={!taskView}
        taskId={taskId}
        projectId={projectId}
        sessionId={sessionId}
        variant="panel"
        active={visible && !discussionHidden}
        focusOnActivate={visible && current && claimFocus && !browserVisible}
        {...(focusRequest ? { focusRequest, draftCursorAtEnd: draftCursorAtEnd === true } : {})}
        collapseComposer={collapseComposer}
        {...(!focused ? { onExpandSession: onFocusMode } : {})}
        composerLabel={title}
        onManageModels={onManageModels}
        onOpenFileReference={(reference) => void openOriginal(reference)}
        incomingQuote={incomingQuote}
        onIncomingQuoteHandled={() => setIncomingQuote(null)}
        {...(onHandToMultivac ? { onHandToMultivac } : {})}
        {...(onDrillDown ? { onDrillDown } : {})}
      />
      </div>
      {filesOpen && workingDirectory && <div className="conversation-original" hidden={!browserVisible || readingView === 'discussion'}><FileBrowser key={JSON.stringify([sessionId, workingDirectory.path])} reveal={reveal} onCancelReveal={() => setReveal(null)} sessionId={sessionId} root={workingDirectory.path} reading={reading} setReading={setReading} visible={visible && browserVisible && readingView !== 'discussion'}
        onSelection={(selection) => { setFileSelection(selection); if (selection) onReadingFocus({ sessionId, root, path: selection.quote.sourceFile.path, focus: 'file', ...(selection.quote.sourceFile.line ? { line: selection.quote.sourceFile.line } : {}), ...(selection.quote.sourceFile.endLine ? { endLine: selection.quote.sourceFile.endLine } : {}), ...(selection.quote.sourceFile.section ? { section: selection.quote.sourceFile.section } : {}) }); }} onReadingFocus={() => { onActivate(); reportReading('file'); }}
        onReference={(quote) => {
          setFileOpenError('');
          setIncomingQuote({ id: ++incomingQuoteId.current, quote: { ...quote, sourceTitle: title } });
          setReadingView(canSplit ? 'auto' : 'discussion');
        }}
        expanded={discussionHidden} onExpand={() => setReadingView(readingView === 'original' ? 'auto' : 'original')}
        onReturn={() => setReadingView(canSplit ? 'auto' : 'discussion')} onClose={() => switchSlot('closed')} /></div>}
      {gitOpen && visible && browserVisible && workingDirectory && readingView !== 'discussion' && <div className="conversation-original git-original">
        {fileOpenError && <div className="conversation-file-notice" role="alert"><span>{fileOpenError}</span>
          <button type="button" className="icon-button" aria-label="关闭提示" onClick={() => setFileOpenError('')}><X /></button></div>}
        <GitBrowser key={JSON.stringify([workspaceId, sessionId, root])} id={sessionId} root={root} scene={scene.git}
          update={change => updateReading(s => {
            const git = change(s.git);
            if (git.scope !== s.git.scope || git[git.scope].selected !== s.git[s.git.scope].selected) fileOpenAbort.current?.abort();
            return { ...s, git };
          })} expanded={discussionHidden}
          onExpand={() => setReadingView(readingView === 'original' ? 'auto' : 'original')}
          onReturn={() => setReadingView(canSplit ? 'auto' : 'discussion')} onClose={() => switchSlot('closed')}
          onOpen={path => void openOriginal({ root, path, href: path })} />
      </div>}
      </div>
      {filesOpen && fileSelection && browserVisible && readingView !== 'discussion' && createPortal(<div className="selection-toolbar" role="toolbar" aria-label="原文选中内容操作" style={{ left: fileSelection.left, top: fileSelection.top }} onMouseDown={(event) => event.preventDefault()}>
        <button onClick={() => useFileSelection('quote')}><Quote />引用</button>
        {onDrillDown && <button onClick={() => useFileSelection('drill')}><Layers3 />深入一层</button>}
        {onHandToMultivac && <button onClick={() => useFileSelection('hand')}><MultivacIcon />交给 Multivac</button>}
        <Tooltip content="关闭选中工具条"><button aria-label="关闭原文选中工具条" onClick={() => { fileSelection.clear(); setFileSelection(null); }}><X /></button></Tooltip>
      </div>, document.body)}
    </section>
  );
}

/**
 * 子会话标题栏里的来源入口：收进会话元信息行，避免与标题和首条引用重复占位；
 * 点击展开完整选中原文，点击别处或按 Esc 收起。
 */
function StackOriginPopover({ originText, visible }: { originText: string; visible: boolean }) {
  const [open, setOpen] = useState(false);
  const [left, setLeft] = useState<number | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const detailId = useId();

  useEffect(() => {
    if (!visible) setOpen(false);
  }, [visible, originText]);

  useLayoutEffect(() => {
    if (!open) {
      setLeft(null);
      return;
    }
    const trigger = triggerRef.current;
    const popover = popoverRef.current;
    const header = trigger?.closest('.conversation-header');
    if (!trigger || !popover || !header) return;
    const updatePosition = () => {
      const headerRect = header.getBoundingClientRect();
      const triggerRect = trigger.getBoundingClientRect();
      const popoverRect = popover.getBoundingClientRect();
      const idealLeft = triggerRect.left - headerRect.left;
      const maxLeft = Math.max(12, headerRect.width - popoverRect.width - 12);
      setLeft(Math.max(12, Math.min(idealLeft, maxLeft)));
    };
    updatePosition();
    const observer = new ResizeObserver(updatePosition);
    observer.observe(header);
    return () => observer.disconnect();
  }, [open, originText]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);

  return (
    <div
      className="stack-source"
      ref={rootRef}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return;
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }}
    >
      <Tooltip content={open ? undefined : `来自父会话的选中内容：\n${originText}`}>
        <button
          type="button"
          ref={triggerRef}
          className="stack-source-trigger"
          aria-expanded={open}
          aria-controls={open ? detailId : undefined}
          aria-label="来自父会话的选中内容"
          onClick={() => setOpen((value) => !value)}
        >
          <Layers3 aria-hidden="true" />
          <span>来源内容</span>
          <ChevronDown aria-hidden="true" />
        </button>
      </Tooltip>
      {open && (
        <div
          id={detailId}
          ref={popoverRef}
          className="stack-source-popover"
          role="dialog"
          aria-label="来自父会话的选中内容"
          style={left !== null ? { left } : undefined}
          tabIndex={-1}
        >
          <div className="stack-source-header">
            <Layers3 aria-hidden="true" />
            <span>来自父会话的选中内容</span>
          </div>
          <p>{originText}</p>
        </div>
      )}
    </div>
  );
}

/**
 * 会话标题栏菜单（按原型）：只放已实现的会话操作——归入项目、授权、工具自动审核开关、重置与归档。
 * 点击菜单项先收起菜单再执行（确认卡随之打开）；Esc 收起并把焦点还给按钮，点别处收起；
 * 上下方向键在菜单项之间移动。
 */
function SessionTitleMenu({ sessionId, visible, title, onMoveToProject, onArchive, onReset, resetSession = null, toolReviewSession, toolReviewModel }: {
  sessionId: string;
  visible: boolean;
  title: string;
  onMoveToProject?: () => void;
  onArchive?: () => void;
  onReset?: () => void;
  resetSession?: WorkspaceSession | null;
  toolReviewSession: WorkspaceSession | null;
  toolReviewModel: ToolReviewModelState;
}) {
  const resetAvailability = useSessionResetAvailability(resetSession, '会话记录尚未读取。');
  const resetBlocked = resetAvailability.kind === 'unavailable' ? resetAvailability.reason : '';
  const resetNoteId = useId();
  const [open, setOpen] = useState(false);
  const [authorizationsOpen, setAuthorizationsOpen] = useState(false);
  useEffect(() => { if (!visible) { setOpen(false); setAuthorizationsOpen(false); } }, [visible]);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector<HTMLElement>('[role^="menuitem"]')?.focus();
    const dismiss = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === 'Escape') {
      // 只收起菜单，不连带收起侧栏等外层。
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
      return;
    }
    if (event.key === 'Tab') {
      setOpen(false);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const items = [...(listRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])];
    const index = items.indexOf(document.activeElement as HTMLElement);
    const step = event.key === 'ArrowDown' ? 1 : -1;
    items[(index + step + items.length) % items.length]?.focus();
  }

  const act = (handler: () => void) => () => {
    setOpen(false);
    handler();
  };

  return (
    <div className="session-menu" ref={rootRef} onKeyDown={open ? onKeyDown : undefined}>
      <Tooltip content="更多操作">
        <button
          type="button"
          ref={triggerRef}
          className="icon-button"
          aria-label={`「${title}」的更多操作`}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
        >
          <MoreHorizontal aria-hidden="true" />
        </button>
      </Tooltip>
      {open && (
        <div className="session-menu-list" role="menu" aria-label={`「${title}」的更多操作`} ref={listRef}>
          {onMoveToProject && (
            <button type="button" role="menuitem" onClick={act(onMoveToProject)}>
              <FolderInput aria-hidden="true" />
              归入项目…
            </button>
          )}
          <button type="button" role="menuitem" onClick={act(() => { triggerRef.current?.focus(); setAuthorizationsOpen(true); })}><ShieldCheck />授权</button>
          {toolReviewSession && <ToolReviewMenuItem session={toolReviewSession} modelConfigured={toolReviewModel} />}
          {onReset && (
            // 不可用时仍可用方向键到达，原因直接写在菜单项下；不自动停止运行。
            <button
              type="button"
              role="menuitem"
              className={resetBlocked ? 'session-menu-blocked' : undefined}
              aria-disabled={resetBlocked ? true : undefined}
              {...(resetBlocked ? { 'aria-describedby': resetNoteId } : {})}
              onClick={resetBlocked ? undefined : act(onReset)}
            >
              <RotateCcw aria-hidden="true" />
              <span className="session-menu-label">
                重置会话…
                {resetBlocked && <small id={resetNoteId}>{resetBlocked}</small>}
              </span>
            </button>
          )}
          {onArchive && (
            <button type="button" role="menuitem" onClick={act(onArchive)}>
              <Archive aria-hidden="true" />
              归档
            </button>
          )}
        </div>
      )}
      {authorizationsOpen && <SessionAuthorizationsDialog sessionId={sessionId} title={title} onClose={() => setAuthorizationsOpen(false)} />}
    </div>
  );
}
