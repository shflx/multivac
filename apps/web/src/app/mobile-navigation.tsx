import { useLayoutEffect, type RefObject } from 'react';
import { CalendarDays, Inbox, MessageCircle, Settings } from 'lucide-react';
import { useTaskRequests } from '../features/tasks/task-requests-provider.js';
import './mobile-navigation.css';

export type MobileTab = 'conversation' | 'daily' | 'inbox' | 'settings';

/**
 * 手机端底部导航：本机模式展示四栏（对话 / 日常 / Inbox / 设置），
 * 远程访问模式按服务端权限仅展示支持的栏目（对话 / Inbox / 设置）。
 * current 为 null 时（例如窄屏下停留在桌面专属页提示）不高亮任何一项。
 */
export function MobileNavigation({
  current,
  onConversation,
  onDaily,
  onInbox,
  onSettings,
}: {
  current: MobileTab | null;
  onConversation: () => void;
  onDaily?: (() => void) | undefined;
  onInbox: () => void;
  onSettings: () => void;
}) {
  const { pendingCount } = useTaskRequests();
  return (
    <nav className="mobile-navigation" aria-label="手机导航">
      <button type="button" aria-current={current === 'conversation' ? 'page' : undefined} onClick={onConversation}>
        <span className="mobile-nav-icon" aria-hidden="true">
          <MessageCircle size={19} strokeWidth={1.85} />
        </span>
        <span className="mobile-nav-label">对话</span>
      </button>

      {onDaily && (
        <button type="button" aria-current={current === 'daily' ? 'page' : undefined} onClick={onDaily}>
          <span className="mobile-nav-icon" aria-hidden="true">
            <CalendarDays size={19} strokeWidth={1.85} />
          </span>
          <span className="mobile-nav-label">日常</span>
        </button>
      )}

      <button type="button" aria-current={current === 'inbox' ? 'page' : undefined} onClick={onInbox}>
        <span className="mobile-nav-icon" aria-hidden="true">
          <Inbox size={19} strokeWidth={1.85} />
        </span>
        <span className="mobile-nav-label">Inbox</span>
        {pendingCount > 0 && <span className="mobile-pending-count">{pendingCount}</span>}
      </button>

      <button type="button" aria-current={current === 'settings' ? 'page' : undefined} onClick={onSettings}>
        <span className="mobile-nav-icon" aria-hidden="true">
          <Settings size={19} strokeWidth={1.85} />
        </span>
        <span className="mobile-nav-label">设置</span>
      </button>
    </nav>
  );
}

/** 软键盘缩小可视视口时，收起底栏，只让当前内容适配键盘上方的空间。 */
export function useMobileKeyboard(root: RefObject<HTMLDivElement | null>, enabled: boolean, resizeWebView = false): void {
  useLayoutEffect(() => {
    const element = root.current;
    const viewport = window.visualViewport;
    if (!enabled || !element || !viewport) return;
    let width = window.innerWidth;
    let fullHeight = window.innerHeight;
    function fit() {
      if (!element || !viewport) return;
      // 安卓原生 Insets 可能同时缩小两个视口。只在设备输入时保留同宽的键盘前高度，旋转后重新测量。
      const editing = resizeWebView && document.activeElement?.matches('textarea, input, [contenteditable="true"]');
      if (!editing || width !== window.innerWidth) fullHeight = window.innerHeight;
      width = window.innerWidth;
      fullHeight = Math.max(fullHeight, window.innerHeight);
      const height = editing ? fullHeight : document.documentElement.clientHeight;
      const keyboard = viewport.scale === 1 && height - viewport.height > 100;
      element.toggleAttribute('data-mobile-keyboard', keyboard);
      element.style.setProperty('--mobile-height', keyboard ? `${viewport.height}px` : '100dvh');
      element.style.setProperty('--mobile-top', keyboard ? `${viewport.offsetTop}px` : '0px');
    }
    fit();
    if (resizeWebView) {
      window.addEventListener('resize', fit);
      element.addEventListener('focusout', fit);
    }
    viewport.addEventListener('resize', fit);
    viewport.addEventListener('scroll', fit);
    return () => {
      window.removeEventListener('resize', fit);
      element.removeEventListener('focusout', fit);
      viewport.removeEventListener('resize', fit);
      viewport.removeEventListener('scroll', fit);
      element.removeAttribute('data-mobile-keyboard');
      element.style.removeProperty('--mobile-height');
      element.style.removeProperty('--mobile-top');
    };
  }, [root, enabled, resizeWebView]);
}
