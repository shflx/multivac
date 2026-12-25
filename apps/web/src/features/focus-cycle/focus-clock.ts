import type { DesktopClock, FocusCycle } from '@multivac/contracts';

/** 服务端时钟的一次采样；sampledAt 是请求往返中点的单调时刻，不受浏览器墙钟偏差影响。 */
export interface ClockSample extends DesktopClock { sampledAt: number }
export type FocusPhase = Exclude<FocusCycle['phase'], 'off'>;

export const FOCUS_PHASES = ['harvest', 'focus', 'rest'] as const satisfies readonly FocusPhase[];
export const PHASE_LABELS: Record<FocusPhase, string> = { harvest: '处理', focus: '专注', rest: '休息' };

/** 专注最后一分钟图标转为琥珀色。 */
const ENDING_SECONDS = 60;

export interface FocusView { phase: FocusCycle['phase']; seconds: number; progress: number; ending: boolean; label: string }

/** 由采样推算当前显示；剩余秒数向上取整且不小于零，阶段只由服务端推进。 */
export function focusView({ cycle, serverNow, sampledAt }: ClockSample, monotonicNow: number): FocusView {
  if (cycle.phase === 'off') return { phase: 'off', seconds: 0, progress: 0, ending: false, label: '专注循环已关闭' };
  const now = serverNow + monotonicNow - sampledAt;
  const seconds = Math.max(0, Math.ceil((cycle.endsAt - now) / 1000));
  const progress = Math.min(1, Math.max(0, (now - cycle.startedAt) / (cycle.endsAt - cycle.startedAt)));
  return { phase: cycle.phase, seconds, progress, ending: cycle.phase === 'focus' && seconds <= ENDING_SECONDS,
    label: `${PHASE_LABELS[cycle.phase]} · 剩 ${Math.ceil(seconds / 60)} 分钟` };
}

export function formatCountdown(seconds: number): string {
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

/** 只接受 1–180 的十进制整数；其他输入由调用方恢复原值。 */
export function parseMinutes(text: string): number | null {
  const value = /^\d{1,3}$/u.test(text.trim()) ? Number(text) : 0;
  return value >= 1 && value <= 180 ? value : null;
}
