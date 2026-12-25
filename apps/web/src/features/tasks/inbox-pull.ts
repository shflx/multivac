import type { PullMeta } from '@multivac/contracts';

/** 拉取图标的提示：只说明有没有新内容和上次时间，不透露尚未纳入的数量。 */
export function pullHint(pull: PullMeta | null): string {
  if (!pull) return '正在读取 Inbox';
  if (!pull.enabled) return '实时更新，无需拉取';
  const time = new Date(pull.lastPulledAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  return `${pull.hasUnpulled ? '拉取新内容' : '没有新内容'} · 上次 ${time}`;
}
