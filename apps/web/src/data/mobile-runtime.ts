import { notifyAccessFailure } from './access-api.js';
import { useSyncExternalStore } from 'react';

type StoragePort = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const listeners = new Set<() => void>();
type Recovery = (mode: 'initial' | 'reconnect') => Promise<void>;
const recoveries = new Set<Recovery>();
let storage: StoragePort | null = null;
let writable = true;
let storageError = false;
function publish() { for (const notify of listeners) notify(); }
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function mobileStorage() { return storage; }
export function mobileWritable() { return writable; }
export function useMobileWritable() { return useSyncExternalStore(subscribe, mobileWritable, mobileWritable); }
export function useMobileStorageError() { return useSyncExternalStore(subscribe, () => storageError, () => storageError); }
export function setMobileWritable(value: boolean) {
  if (value === writable) return;
  writable = value;
  publish();
}

/** 只在原生核对版本、网页确认设备身份后创建。读写失败的键以本次内存值为准。 */
export function beginMobileSession(scope: string, getStorage: () => StoragePort = () => localStorage) {
  const prefix = `mv.mobile.v1:${scope}:global-coordinator:`;
  const fallback = new Map<string, string | null>();
  function failed() {
    if (storageError) return;
    storageError = true;
    queueMicrotask(publish);
  }
  function write(key: string, value: string | null) {
    try {
      if (value === null) getStorage().removeItem(prefix + key);
      else getStorage().setItem(prefix + key, value);
      fallback.delete(key);
    } catch { fallback.set(key, value); failed(); }
  }
  storage = {
    getItem(key) {
      if (fallback.has(key)) return fallback.get(key) ?? null;
      try { return getStorage().getItem(prefix + key); }
      catch { failed(); return null; }
    },
    setItem: write,
    removeItem: key => write(key, null),
  };
  setMobileWritable(false);
}

export function endMobileSession() {
  storage = null;
  storageError = false;
  recoveries.clear();
  setMobileWritable(true);
}

export function onMobileRecovery(recover: Recovery) {
  if (storage) recoveries.add(recover);
  return () => { recoveries.delete(recover); };
}
export async function recoverMobileSession(mode: 'initial' | 'reconnect' = 'reconnect') {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('核对超时。')), 30_000);
  });
  try { await Promise.race([Promise.all([...recoveries].map(recover => recover(mode))), timeout]); }
  finally { clearTimeout(timer); }
}

/** 文件选择器返回时可能正好换票；只等原配对页面完成身份核对和补读。 */
export function waitForMobileLogin(session: StoragePort, response: Response): Promise<boolean> {
  if (storage !== session) return Promise.resolve(false);
  setMobileWritable(false);
  notifyAccessFailure(response);
  return new Promise(resolve => {
    const unsubscribe = subscribe(() => {
      if (writable) finish(storage === session);
    });
    const timer = setTimeout(() => finish(false), 15000);
    function finish(ok: boolean) {
      clearTimeout(timer);
      unsubscribe();
      resolve(ok);
    }
  });
}
