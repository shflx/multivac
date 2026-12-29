import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft } from 'lucide-react';
import { openHistoryLayer } from '../../app/history-layers.js';
import { useNarrowViewport } from '../../app/narrow-viewport.js';
import { focusableWithin, wrapFocusIndex } from '../../components/focus-trap.js';
import { Tooltip } from '../../components/tooltip.js';
import '../subagents/subagents.css';

/**
 * 只读会话的外壳：标题栏、对话内容与代替输入区的说明，不提供发送入口。
 *
 * 桌面外壳里只覆盖全局顶栏以下的区域，顶栏仍可操作，因此按非模态对话框声明；
 * 顶栏切换页面或模式使来源视图隐藏时随之关闭。窄屏与远程入口没有全局顶栏，仍整屏模态覆盖。
 */
export function ReadonlySessionDialog({ label, closeLabel, contentLabel, header, notice, children, onClose, covered = false }: {
  label: string; closeLabel: string; contentLabel: string;
  header: ReactNode; notice: ReactNode; children: ReactNode; onClose: () => void;
  /** 上面叠着下一级只读会话：暂不接受操作，露出后恢复原焦点。 */
  covered?: boolean;
}) {
  const root = useRef<HTMLDivElement>(null), previous = useRef(document.activeElement);
  // 原位锚点：浮层挂到 body，借锚点找到来源视图所在的外壳与隐藏状态。
  const anchor = useRef<HTMLSpanElement>(null), [inShell, setInShell] = useState(false);
  const narrow = useNarrowViewport(), framed = inShell && !narrow;

  useLayoutEffect(() => {
    root.current?.querySelector<HTMLButtonElement>('button')?.focus();
    return () => { if (previous.current instanceof HTMLElement && previous.current.isConnected) previous.current.focus({ preventScroll: true }); };
  }, []);

  useLayoutEffect(() => { setInShell(!!anchor.current?.closest('.app-shell')); }, []);

  const lastFocus = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    // React 18 不识别 inert 属性，直接写 DOM；须先解除再恢复焦点。
    if (root.current) root.current.inert = covered;
    if (!covered) lastFocus.current?.focus({ preventScroll: true });
  }, [covered]);

  // 外壳各页面切换时只加 hidden 隐藏不卸载；来源视图被隐藏即说明已离开该页，关闭浮层。
  // 观察器只随 framed 重建：若跟着父级重渲染重建，同一次提交里的 hidden 变化会随旧观察器断开而丢失。
  const closeRef = useRef(onClose);
  useLayoutEffect(() => { closeRef.current = onClose; });

  // 导航手势、侧键和快捷键的后退先关闭最上层只读会话，不直接离开底层页面。
  useLayoutEffect(() => root.current ? openHistoryLayer({ element: root.current, close: () => closeRef.current() }) : undefined, []);

  useLayoutEffect(() => {
    const source = anchor.current?.parentElement;
    if (!framed || !source) return;
    const sync = () => { if (source.closest('[hidden]')) closeRef.current(); };
    const observer = new MutationObserver(sync);
    observer.observe(document.body, { attributes: true, attributeFilter: ['hidden'], subtree: true });
    sync();
    return () => observer.disconnect();
  }, [framed]);

  return <><span ref={anchor} hidden />{createPortal(
    <div className={`subagent-session${framed ? ' framed' : ''}`} ref={root} role="dialog" aria-modal={framed ? undefined : true} aria-label={label}
      onFocus={event => { lastFocus.current = event.target; }}
      onPointerDown={framed ? undefined : event => event.stopPropagation()}
      onKeyDown={event => {
        if (!framed || event.key === 'Escape' || event.key === 'Tab') event.stopPropagation();
        if (event.key === 'Escape') { event.preventDefault(); onClose(); }
        if (event.key === 'Tab') { const items = focusableWithin(event.currentTarget); const next = wrapFocusIndex(items.length, items.indexOf(document.activeElement as HTMLElement), event.shiftKey); if (next !== null) { event.preventDefault(); items[next]?.focus(); } }
      }}>
      <header className="subagent-session-header">
        <Tooltip content="返回"><button type="button" className="icon-button" aria-label={closeLabel} onClick={onClose}><ArrowLeft aria-hidden="true" /></button></Tooltip>
        {header}
      </header>

      <section className="assistant-conversation" aria-label={contentLabel}>
        {children}

        <div className="assistant-composer task-readonly">
          <p className="task-session-notice">{notice}</p>
        </div>
      </section>
    </div>,
    document.body,
  )}</>;
}
