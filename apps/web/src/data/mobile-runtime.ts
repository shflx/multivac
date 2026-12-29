import { useSyncExternalStore } from 'react';

type StoragePort = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const listeners = new Set<() => void>();
const recoveries = new Set<() => Promise<void>>();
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
export function useMobileStorageError() { return useSyncExternalStore(subscribe, () => storageError); }
export function setMobileWritable(value: boolean) {
  if (value === writable) return;
  writable = value;
  publish();
}

/** 只在原生核对版本、网页确认远程身份后创建。读写失败的键以本次内存值为准。 */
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

export function onMobileRecovery(recover: () => Promise<void>) {
  if (storage) recoveries.add(recover);
  return () => { recoveries.delete(recover); };
}
export async function recoverMobileSession() {
  await Promise.all([...recoveries].map(recover => recover()));
}
