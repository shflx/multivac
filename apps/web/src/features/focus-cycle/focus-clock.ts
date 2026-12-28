import type { DesktopClock, FocusCycle } from '@multivac/contracts';

/** 服务端时钟的一次采样；sampledAt 是请求往返中点的单调时刻，不受浏览器墙钟偏差影响。 */
export interface ClockSample extends DesktopClock { sampledAt: number }
export type FocusPhase = Exclude<FocusCycle['phase'], 'off'>;

export const FOCUS_PHASES = ['harvest', 'focus', 'rest'] as const satisfies readonly FocusPhase[];
export const PHASE_LABELS: Record<FocusPhase, string> = { harvest: '调度', focus: '专注', rest: '休息' };
export const NEXT_PHASE: Record<FocusPhase, FocusPhase> = { harvest: 'focus', focus: 'rest', rest: 'harvest' };

/** 专注最后一分钟图标转为琥珀色。 */
const ENDING_SECONDS = 60;

/** due 表示时间已到、等待用户选择；阶段在用户操作前不变。 */
export type FocusView =
  | { phase: 'off'; label: string }
  | { phase: FocusPhase; due: false; seconds: number; progress: number; ending: boolean; label: string }
  | { phase: FocusPhase; due: true; since: string; label: string };

function sinceText(elapsed: number): string {
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) return '刚刚到点';
  return minutes < 60 ? `已到点 ${minutes} 分钟` : `已到点 ${Math.floor(minutes / 60)} 小时`;
}

/** 由采样推算当前显示；剩余秒数向上取整，结束时间已过即为已到点。 */
export function focusView({ cycle, serverNow, sampledAt }: ClockSample, monotonicNow: number): FocusView {
  if (cycle.phase === 'off') return { phase: 'off', label: '专注循环已关闭' };
  const now = serverNow + monotonicNow - sampledAt;
  const name = PHASE_LABELS[cycle.phase];
  if (now >= cycle.endsAt) {
    const since = sinceText(now - cycle.endsAt);
    return { phase: cycle.phase, due: true, since, label: `${name}时间到 · ${since}` };
  }
  const seconds = Math.ceil((cycle.endsAt - now) / 1000);
  const progress = Math.max(0, (now - cycle.startedAt) / (cycle.endsAt - cycle.startedAt));
  return { phase: cycle.phase, due: false, seconds, progress, ending: cycle.phase === 'focus' && seconds <= ENDING_SECONDS,
    label: `${name} · 剩 ${Math.ceil(seconds / 60)} 分钟` };
}

export function formatCountdown(seconds: number): string {
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

/** 分钟数写成“5 小时 20 分”，整点省略分钟。 */
export function formatMinutes(total: number): string {
  const hours = Math.floor(total / 60), minutes = total % 60;
  return hours ? `${hours} 小时${minutes ? ` ${minutes} 分` : ''}` : `${minutes} 分`;
}

/** 只接受 1–180 的十进制整数；其他输入由调用方恢复原值。 */
export function parseMinutes(text: string): number | null {
  const value = /^\d{1,3}$/u.test(text.trim()) ? Number(text) : 0;
  return value >= 1 && value <= 180 ? value : null;
}
