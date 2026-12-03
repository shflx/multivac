import { useSyncExternalStore } from 'react';

const TASK_PROMPTS_KEY = 'multivac.mobile.show-task-prompts';
const PREFERENCE_EVENT = 'multivac.mobile-preferences-change';

/** 读取手机端输入框上方快捷任务提示开关（默认开启）。 */
export function readShowMobileTaskPrompts(): boolean {
  try {
    return window.localStorage.getItem(TASK_PROMPTS_KEY) !== 'false';
  } catch {
    return true;
  }
}

/** 写入手机端快捷任务提示开关并通知同页订阅者。 */
export function writeShowMobileTaskPrompts(show: boolean): void {
  try {
    window.localStorage.setItem(TASK_PROMPTS_KEY, show ? 'true' : 'false');
  } catch {
    /* 存储不可用时不阻断交互。 */
  }
  window.dispatchEvent(new Event(PREFERENCE_EVENT));
}

function subscribe(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === TASK_PROMPTS_KEY) onChange();
  };
  window.addEventListener(PREFERENCE_EVENT, onChange);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(PREFERENCE_EVENT, onChange);
    window.removeEventListener('storage', onStorage);
  };
}

/** 订阅手机端快捷任务提示显示开关。 */
export function useShowMobileTaskPrompts(): boolean {
  return useSyncExternalStore(subscribe, readShowMobileTaskPrompts, () => true);
}
