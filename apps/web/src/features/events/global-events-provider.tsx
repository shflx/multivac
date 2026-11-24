import { onNoteAccessChange, verifyNoteAccess } from '../../data/note-access.js';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { NARROW_VIEWPORT_QUERY } from '../../app/narrow-viewport.js';
import { GlobalEventStream } from './global-event-stream.js';

const GlobalEventsContext = createContext<GlobalEventStream | null>(null);

/**
 * 本窗口唯一的全局事件流：会话状态（`AssistantSessionsProvider`）与工作台同步（`WorkbenchSyncProvider`）
 * 都从这一条连接取事件，不再各自建立连接。
 */
export function GlobalEventsProvider({ children }: { children: ReactNode }) {
  const [stream] = useState(() => new GlobalEventStream());

  useEffect(() => {
    stream.open();
    const unwatch = stream.subscribeWorkbench(event => { if (event.type === 'workbench.connected') void verifyNoteAccess(); });
    const unsubscribe = onNoteAccessChange(() => { stream.close(); stream.open(); });
    const resume = () => {
      if (document.visibilityState !== 'visible' || !window.matchMedia(NARROW_VIEWPORT_QUERY).matches) return;
      // 后台挂起的连接可能尚未报告断线。沿用已有游标，立即续流并触发补读。
      stream.close();
      stream.open();
    };
    document.addEventListener('visibilitychange', resume);
    const restore = (event: PageTransitionEvent) => { if (event.persisted) resume(); };
    window.addEventListener('pageshow', restore);
    return () => {
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('pageshow', restore);
      unwatch(); unsubscribe(); stream.close();
    };
  }, [stream]);

  return <GlobalEventsContext.Provider value={stream}>{children}</GlobalEventsContext.Provider>;
}

export function useGlobalEvents(): GlobalEventStream {
  const stream = useContext(GlobalEventsContext);
  if (!stream) throw new Error('全局事件流必须在 GlobalEventsProvider 内使用。');
  return stream;
}
