import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState } from 'react';
import { AssistantApiError } from '../../data/assistant-api.js';

type Reload = () => Promise<void>;
export const FileRefresh = createContext<{ readers: Set<Reload>; busy: boolean } | null>(null);

export function useFileRefresh() {
  const [readers] = useState(() => new Set<Reload>());
  const [busy, setBusy] = useState(false);
  const refreshing = useRef(false);
  const refresh = async () => {
    if (refreshing.current) return;
    refreshing.current = true;
    setBusy(true);
    try { await Promise.all(Array.from(readers, reload => reload())); }
    finally {
      refreshing.current = false;
      setBusy(false);
    }
  };
  return { readers, busy, refresh };
}

/** 来源由组件 key 隔离；同一来源只允许最后一次读取发布结果。 */
export function useFileResource<T>(read: (signal: AbortSignal) => Promise<T>, delay = 0, equal?: (a: T, b: T) => boolean) {
  const group = useContext(FileRefresh);
  const readers = group?.readers;
  const [value, setValue] = useState<T | null>(null);
  const [cause, setCause] = useState<Error | null>(null);
  const request = useRef<AbortController | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const reload = useCallback(async () => {
    window.clearTimeout(timer.current);
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    try {
      const result = await read(signal);
      if (signal.aborted) return;
      setValue(previous => previous && equal?.(previous, result) ? previous : result);
      setCause(null);
    } catch (reason) {
      if (signal.aborted) return;
      if (reason instanceof AssistantApiError && reason.status >= 400 && reason.status < 500) setValue(null);
      setCause(reason instanceof Error ? reason : new Error('读取失败。'));
    }
  }, [read, equal]);
  useLayoutEffect(() => {
    readers?.add(reload);
    timer.current = window.setTimeout(reload, delay);
    return () => {
      readers?.delete(reload);
      window.clearTimeout(timer.current);
      request.current?.abort();
    };
  }, [readers, reload, delay]);
  const error = cause?.message ?? '';
  return { value, reload, cause, busy: group?.busy, error: error && value ? `刷新失败，显示的是上次内容。${error}` : error };
}
