import { useCallback, useRef, useState } from 'react';
import { emptyReading, readingStorageKey, restoreReading, type ReadingScene, type SessionReading } from './reading-scene.js';

export type UpdateReading = (change: (scene: ReadingScene) => ReadingScene) => void;

type UpdateSlot = (change: (scene: SessionReading) => SessionReading) => void;

export function useReadingScene(workspaceId: string, sessionId: string, root: string): [SessionReading, UpdateSlot] {
  const key = readingStorageKey(workspaceId, sessionId);
  const load = () => {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? restoreReading(localStorage.getItem(readingStorageKey(workspaceId, sessionId, 1)), root, true) : restoreReading(raw, root);
    } catch { return emptyReading(root); }
  };
  const [stored, setStored] = useState(() => ({ key, scene: load() }));
  let scene = stored.scene;
  if (stored.key !== key || scene.root !== root) {
    scene = load();
    setStored({ key, scene });
  }
  const latest = useRef({ key, scene });
  latest.current = { key, scene };
  const update = useCallback<UpdateSlot>((change) => {
    const current = latest.current;
    const base = current.key === key && current.scene.root === root ? current.scene : load();
    const next = { key, scene: change(base) };
    // 先落盘再请求呈现切换；父布局在同一事件中卸载此实例也不会丢失更新。
    latest.current = next;
    try { const raw = JSON.stringify(next.scene); if (raw.length <= 1024 * 1024) localStorage.setItem(key, raw); } catch { /* 存储不可用时仍保留本次页面的阅读现场。 */ }
    setStored(next);
  }, [key, root]);
  return [scene, update];
}
