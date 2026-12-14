import { newCommandId } from '../../data/command-id.js';
import type { Content } from '../../data/whiteboard-api.js';
import type { WhiteboardWrite } from '@multivac/contracts';

export type View = { scrollX: number; scrollY: number; zoom: number };
export type Pending = { request: WhiteboardWrite; files: Content['files']; edit: number };
export type Draft = Content & { revision: number; edit: number; pending: Pending | null };

function result<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// 标签页存活期间独占自己的草稿；刷新或关闭后，下一次打开可接管空闲草稿。
async function claim(key: string) {
  return new Promise<boolean>((resolve, reject) => {
    void navigator.locks.request(key, { ifAvailable: true }, lock => {
      resolve(!!lock);
      if (lock) return new Promise<void>(() => {});
    }).catch(reject);
  });
}

export async function openStore(scope: string) {
  const request = indexedDB.open('multivac-whiteboard', 1);
  request.onupgradeneeded = () => request.result.createObjectStore('records');
  const db = await result(request);
  const records = () => db.transaction('records').objectStore('records');
  const keys = await result(records().getAllKeys(IDBKeyRange.bound(`${scope}:`, `${scope}:~`)));
  const prior = sessionStorage.getItem(scope);
  let key = '';
  for (const candidate of [prior, ...keys, `${scope}:${newCommandId()}`]) {
    if (typeof candidate === 'string' && candidate.startsWith(`${scope}:`) && await claim(candidate)) {
      key = candidate;
      break;
    }
  }
  if (!key) throw new Error('无法打开本机草稿。');
  sessionStorage.setItem(scope, key);
  function save(id: string, value: Draft | View | null) {
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction('records', 'readwrite');
      const store = tx.objectStore('records');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      if (value) store.put(value, id);
      else store.delete(id);
    });
  }
  const draft: Draft | undefined = await result(records().get(key));
  const view: View | undefined = await result(records().get(scope));
  return { draft, view, persist: (value: Draft | null) => save(key, value),
    viewport: (value: View) => save(scope, value) };
}
