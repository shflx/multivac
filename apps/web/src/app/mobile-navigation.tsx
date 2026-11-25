import { useLayoutEffect, type RefObject } from 'react';
import { Inbox, MessageCircle } from 'lucide-react';
import { useTaskRequests } from '../features/tasks/task-requests-provider.js';
import './mobile-navigation.css';

/** current 为当前所在的底栏项；窄屏读书等不属于任何一项的页面传 null，两项都不高亮。 */
export function MobileNavigation({ current, onConversation, onInbox }: { current: 'conversation' | 'inbox' | null; onConversation: () => void; onInbox: () => void }) {
  const { pendingCount } = useTaskRequests();
  return <nav className="mobile-navigation" aria-label="手机导航">
    <button type="button" aria-current={current === 'conversation' ? 'page' : undefined} onClick={onConversation}><MessageCircle aria-hidden="true" />对话</button>
    <button type="button" aria-current={current === 'inbox' ? 'page' : undefined} onClick={onInbox}>
      <Inbox aria-hidden="true" />Inbox{pendingCount > 0 && <span className="mobile-pending-count">{pendingCount}</span>}
    </button>
  </nav>;
}

/** 软键盘缩小可视视口时，收起底栏，只让当前内容适配键盘上方的空间。 */
export function useMobileKeyboard(root: RefObject<HTMLDivElement | null>, enabled: boolean): void {
  useLayoutEffect(() => {
    const element = root.current;
    const viewport = window.visualViewport;
    if (!enabled || !element || !viewport) return;
    function fit() {
      if (!element || !viewport) return;
      const keyboard = viewport.scale === 1 && document.documentElement.clientHeight - viewport.height > 100;
      element.toggleAttribute('data-mobile-keyboard', keyboard);
      element.style.setProperty('--mobile-height', keyboard ? `${viewport.height}px` : '100dvh');
      element.style.setProperty('--mobile-top', keyboard ? `${viewport.offsetTop}px` : '0px');
    }
    fit();
    viewport.addEventListener('resize', fit);
    viewport.addEventListener('scroll', fit);
    return () => {
      viewport.removeEventListener('resize', fit);
      viewport.removeEventListener('scroll', fit);
      element.removeAttribute('data-mobile-keyboard');
      element.style.removeProperty('--mobile-height');
      element.style.removeProperty('--mobile-top');
    };
  }, [root, enabled]);
}
