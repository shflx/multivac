import { mobileStorage } from '../../data/mobile-runtime.js';
import type { Tab } from './ports.js';

/** 可选栏目；Multivac、日常和 Inbox 始终在底栏。 */
export type OptionalTab = Extract<Tab, 'sessions' | 'tasks'>;
export type OptionalTabs = Readonly<Record<OptionalTab, boolean>>;

const KEY = 'device-tabs';
const ORDER: readonly Tab[] = ['multivac', 'sessions', 'tasks', 'daily', 'inbox'];

/** 底栏顺序固定，开关只决定是否出现。 */
export function visibleTabs(optional: OptionalTabs): Tab[] {
  return ORDER.filter(tab => (tab !== 'sessions' && tab !== 'tasks') || optional[tab]);
}

/** 偏好随配对设备隔离；内容损坏时回到默认三栏。 */
export function readOptionalTabs(): OptionalTabs {
  try {
    const stored: unknown = JSON.parse(mobileStorage()?.getItem(KEY) ?? 'null');
    if (stored && typeof stored === 'object') {
      return {
        sessions: 'sessions' in stored && stored.sessions === true,
        tasks: 'tasks' in stored && stored.tasks === true,
      };
    }
  } catch { /* 使用默认值。 */ }

  return { sessions: false, tasks: false };
}

export function saveOptionalTabs(optional: OptionalTabs): void {
  mobileStorage()?.setItem(KEY, JSON.stringify(optional));
}
