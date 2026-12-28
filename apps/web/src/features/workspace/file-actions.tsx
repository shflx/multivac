import { ChevronDown, Copy, ExternalLink, FolderOpen, MoreHorizontal, Quote, TextCursorInput, type LucideIcon } from 'lucide-react';
import { createPortal } from 'react-dom';
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import type { AssistantFileQuote, SessionFileEntry } from '@multivac/contracts';
import { getSessionFileTarget, openSessionFile, revealSessionFile } from '../../data/session-files-api.js';
import { Tooltip } from '../../components/tooltip.js';
import { filePathLabel } from '../projects/project-directories.js';
import './file-actions.css';

export const FileActionsActive = createContext(true);
export const FileSourceQuote = createContext<((quote: AssistantFileQuote) => void) | null>(null);

export interface FileActionProps {
  sessionId: string; root: string; path: string; kind: SessionFileEntry['kind'];
  onNotice: (message: string, error: boolean) => void;
  /** inline 模式下由主内容本身作为菜单触发器，不再额外渲染右侧的“…”按钮。 */
  triggerMode?: 'button' | 'inline';
  /** inline 模式下给触发按钮附带的悬停提示文案。 */
  tooltip?: string;
  /** 只有当前阅读位置提供跳转，树节点的菜单只作用于它自身。 */
  readingActions?: { label: string; icon: LucideIcon; disabled?: boolean; run: () => void }[];
}

/** 每个入口持有自己的目标，不读取当前选中项或工作区焦点。 */
export function FileActions({ sessionId, root, path, kind, onNotice, triggerMode = 'button', tooltip, readingActions, children }: FileActionProps & { children: ReactNode }) {
  const active = useContext(FileActionsActive);
  const onQuote = useContext(FileSourceQuote);
  const [anchor, setAnchor] = useState<{ left: number; top: number } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const alive = useRef(false);
  const revealing = useRef(false);
  useEffect(() => { alive.current = active; if (!active) setAnchor(null); return () => { alive.current = false; }; }, [active]);
  const close = () => { setAnchor(null); trigger.current?.focus({ preventScroll: true }); };
  useLayoutEffect(() => {
    if (!anchor || !menu.current) return;
    const rect = menu.current.getBoundingClientRect();
    menu.current.style.left = `${Math.max(8, Math.min(anchor.left, window.innerWidth - rect.width - 8))}px`;
    menu.current.style.top = `${Math.max(8, Math.min(anchor.top, window.innerHeight - rect.height - 8))}px`;
    menu.current.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus({ preventScroll: true });
  }, [anchor]);
  useEffect(() => {
    if (!anchor) return;
    const dismiss = (event: PointerEvent) => { if (!menu.current?.contains(event.target as Node) && !host.current?.contains(event.target as Node)) setAnchor(null); };
    const hide = () => setAnchor(null);
    document.addEventListener('pointerdown', dismiss);
    window.addEventListener('resize', hide);
    return () => { document.removeEventListener('pointerdown', dismiss); window.removeEventListener('resize', hide); };
  }, [anchor]);
  const copy = async (field: 'absolute' | 'name') => {
    close();
    try {
      const target = await getSessionFileTarget(sessionId, path, root, kind);
      if (!alive.current) return;
      await navigator.clipboard.writeText(target[field]);
      if (alive.current) onNotice(field === 'absolute' ? '已复制绝对路径。' : `已复制${kind === 'file' ? '文件' : '目录'}名。`, false);
    } catch (reason) { if (alive.current) onNotice(reason instanceof Error ? reason.message : '复制失败，请检查剪贴板权限。', true); }
  };
  const reference = () => {
    close();
    // 来源来自该菜单的固定入口；立即更新草稿，避免迟到请求覆盖后续引用。
    // 不读正文；文件失效或根变化由发送前的服务端复核反馈，草稿仍保留。
    onQuote?.({ sourceKind: 'file', quoteKind: 'source', sourceSessionId: sessionId, sourceFile: { root, path }, text: '' });
  };
  const reveal = async (event: MouseEvent<HTMLButtonElement>) => {
    if (!event.isTrusted || !navigator.userActivation?.isActive) { onNotice('请在本机点击文件菜单执行系统定位。', true); return; }
    if (revealing.current) return;
    revealing.current = true;
    close();
    try {
      const result = await revealSessionFile(sessionId, path, root, kind);
      if (alive.current) onNotice(result.message, false);
    } catch (reason) { if (alive.current) onNotice(reason instanceof Error ? reason.message : '系统定位结果无法确认，请查看本机文件管理器。', true); }
    finally { revealing.current = false; }
  };
  const openWithDefaultApp = async (event: MouseEvent<HTMLButtonElement>) => {
    if (!event.isTrusted || !navigator.userActivation?.isActive) { onNotice('请在本机点击文件菜单用默认程序打开。', true); return; }
    if (revealing.current) return;
    revealing.current = true;
    close();
    try {
      const result = await openSessionFile(sessionId, path, root);
      if (alive.current) onNotice(result.message, false);
    } catch (reason) { if (alive.current) onNotice(reason instanceof Error ? reason.message : '用系统默认程序打开失败。', true); }
    finally { revealing.current = false; }
  };
  const toggleMenu = () => {
    const rect = trigger.current!.getBoundingClientRect();
    setAnchor(anchor ? null : { left: rect.left, top: rect.bottom + 4 });
  };
  return <div className={`file-action-target${triggerMode === 'inline' ? ' inline-trigger' : ''}`} ref={host} onContextMenu={event => { event.preventDefault(); event.stopPropagation(); setAnchor({ left: event.clientX, top: event.clientY }); }} onKeyDown={event => {
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) { event.preventDefault(); event.stopPropagation(); const rect = trigger.current!.getBoundingClientRect(); setAnchor({ left: rect.left, top: rect.bottom }); }
  }}>
    {triggerMode === 'inline' ? (
      <Tooltip content={tooltip ?? filePathLabel(root, path)} align="start">
        <button
          ref={trigger}
          type="button"
          className="file-action-inline-button"
          aria-label={`「${path || root}」的文件操作`}
          aria-haspopup="menu"
          aria-expanded={Boolean(anchor)}
          onClick={toggleMenu}
        >
          {children}
          <ChevronDown className="file-action-caret" aria-hidden="true" />
        </button>
      </Tooltip>
    ) : (
      <>
        {children}
        <Tooltip content="文件操作"><button ref={trigger} type="button" className="icon-button file-action-trigger" aria-label={`「${path || root}」的文件操作`} aria-haspopup="menu" aria-expanded={Boolean(anchor)} onClick={toggleMenu}><MoreHorizontal aria-hidden="true" /></button></Tooltip>
      </>
    )}
    {active && anchor && createPortal(<div ref={menu} className="file-action-menu" role="menu" aria-label={`「${path || root}」的文件操作`} style={{ left: anchor.left, top: anchor.top }} onContextMenu={event => event.preventDefault()} onKeyDown={event => {
      event.stopPropagation();
      if (event.key === 'Escape') { event.preventDefault(); close(); }
      if (event.key === 'Tab') { event.preventDefault(); close(); }
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault();
        const items = [...menu.current!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')];
        const index = items.indexOf(document.activeElement as HTMLButtonElement);
        items[event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length]?.focus();
      }
    }}>
      {kind === 'file' && onQuote && <>
        <button type="button" role="menuitem" onClick={reference}><Quote aria-hidden="true" />引用到当前会话</button>
        <div className="file-action-separator" role="separator" />
      </>}
      <button type="button" role="menuitem" onClick={() => void copy('absolute')}><Copy aria-hidden="true" />复制绝对路径</button>
      <button type="button" role="menuitem" onClick={() => void copy('name')}><TextCursorInput aria-hidden="true" />复制{kind === 'file' ? '文件' : '目录'}名</button>
      <div className="file-action-separator" role="separator" />
      {kind === 'file' && <button type="button" role="menuitem" onClick={event => void openWithDefaultApp(event)}><ExternalLink aria-hidden="true" />用默认程序打开</button>}
      <button type="button" role="menuitem" onClick={event => void reveal(event)}><FolderOpen aria-hidden="true" />在文件管理器中显示</button>
      {readingActions && <>
        <div className="file-action-separator" role="separator" />
        {readingActions.map(({ label, icon: Icon, disabled, run }) =>
          <button key={label} type="button" role="menuitem" disabled={disabled} onClick={() => { close(); run(); }}><Icon aria-hidden="true" />{label}</button>
        )}
      </>}
    </div>, document.body)}
  </div>;
}
