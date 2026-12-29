import { RUN_STATE_LABELS, type RunSnapshot, type RunsSnapshot } from '@multivac/contracts';

export const activeRunStates = new Set<RunSnapshot['state']>(['preparing', 'running', 'stopping']);

/** 顶栏只概括非零的运行事实，等待用户的事项继续由 Inbox 呈现。 */
export function runSummary(counts: RunsSnapshot['counts']): string {
  const parts = [
    [counts.running, '个执行中'], [counts.anomalies, '个异常'],
    [counts.processesRunning ?? 0, '个进程'],
  ] as const;
  return parts.filter(([count]) => count > 0).map(([count, label]) => `${count} ${label}`).join(' · ') || '没有运行中的任务会话或进程';
}

export function runStateLabel(item: RunSnapshot): string {
  return item.anomaly && item.state === 'running' ? '疑似无进展' : RUN_STATE_LABELS[item.state];
}

export function durationLabel(millis: number): string {
  if (!Number.isFinite(millis)) return '未知';
  const seconds = Math.max(0, Math.floor(millis / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟`;
  const minutes = Math.floor(seconds % 3600 / 60);
  return `${Math.floor(seconds / 3600)} 小时${minutes ? ` ${minutes} 分钟` : ''}`;
}
