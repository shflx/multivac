import { useEffect, useSyncExternalStore } from 'react';
import { DeviceSessionsSchema, type DeviceSession } from '@multivac/contracts';
import { fetchJson } from './assistant-api.js';
import { mobileStorage, mobileWritable, useMobileWritable } from './mobile-runtime.js';

export const DEVICE_SESSIONS_POLL_MS = 5000;

export interface DeviceSessionsState {
  /** null 表示本次连接还没有读到过列表。 */
  sessions: readonly DeviceSession[] | null;
  error: string;
}

async function readDeviceSessions(): Promise<readonly DeviceSession[]> {
  return (await fetchJson('/api/sessions?workspace=all', undefined, DeviceSessionsSchema)).sessions;
}

/**
 * 手机的工作会话列表。会话列表没有推送，列表页、会话标题与底栏运行标记共用这一份数据和一个轮询，
 * 不可见或未连接时不读取。
 */
export class DeviceSessionsStore {
  private state: DeviceSessionsState = { sessions: null, error: '' };
  private readonly listeners = new Set<() => void>();
  private reading: Promise<void> | null = null;
  private watchers = 0;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly read = readDeviceSessions) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  snapshot = () => this.state;

  /** 同一时刻只有一个读取，重复请求等待同一结果。 */
  refresh = (): Promise<void> => {
    this.reading ??= this.load().finally(() => { this.reading = null; });
    return this.reading;
  };

  /** 使用期间保持轮询；最后一个使用者离开后停止。 */
  watch = () => {
    if (this.watchers++ === 0) {
      this.timer = setInterval(this.poll, DEVICE_SESSIONS_POLL_MS);
      document.addEventListener('visibilitychange', this.poll);
    }
    this.poll();

    return () => {
      if (--this.watchers > 0) return;
      clearInterval(this.timer);
      document.removeEventListener('visibilitychange', this.poll);
    };
  };

  private poll = () => {
    if (document.visibilityState === 'visible' && mobileWritable()) void this.refresh();
  };

  private async load() {
    try {
      this.replace({ sessions: await this.read(), error: '' });
    } catch (error) {
      this.replace({ ...this.state, error: error instanceof Error ? error.message : '会话列表未读取，请重试。' });
    }
  }

  private replace(state: DeviceSessionsState) {
    // 轮询结果通常没有变化，不惊动订阅的页面。
    if (JSON.stringify(state) === JSON.stringify(this.state)) return;
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}

let current: { identity: ReturnType<typeof mobileStorage>; store: DeviceSessionsStore } | null = null;

/** 换设备或重新登录后使用新的列表，不沿用上一个身份的数据。 */
function deviceSessionsStore(): DeviceSessionsStore {
  const identity = mobileStorage();
  if (!current || current.identity !== identity) current = { identity, store: new DeviceSessionsStore() };
  return current.store;
}

export function useDeviceSessions(active: boolean): DeviceSessionsState & { refresh: () => Promise<void> } {
  const store = deviceSessionsStore();
  const state = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const writable = useMobileWritable();

  // 进入页面或连接恢复时立即读取一次，之后由共用轮询更新。
  useEffect(() => active && writable ? store.watch() : undefined, [store, active, writable]);

  return { ...state, refresh: store.refresh };
}
