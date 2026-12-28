import { useSyncExternalStore } from 'react';
import { useTaskRequests } from '../tasks/task-requests-provider.js';
import type { FocusTimeView } from './focus-time-store.js';

const LOADING: FocusTimeView = { status: 'loading' };
const idle = () => () => undefined;

/** 读取本窗口共享的流动时间；仅本机桌面且 active 时读取和推进。 */
export function useFocusTime(active: boolean): { view: FocusTimeView; retry: () => void } {
  const { store } = useTaskRequests();
  const focusTime = store?.readsClock ? store.focusTime : null;
  const view = useSyncExternalStore(active && focusTime ? focusTime.subscribe : idle, () => focusTime?.snapshot() ?? LOADING, () => LOADING);
  return { view, retry: () => focusTime?.refresh() };
}
