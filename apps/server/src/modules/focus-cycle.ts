import { FocusCycleSchema, type FocusCycle, type FocusControl, type FocusSegment } from '@multivac/contracts';
import { checkSchema } from './validation.js';
import { TaskServiceError } from './tasks/task-error.js';

type Phase = Exclude<FocusCycle['phase'], 'off'>;
type Intent = FocusControl | { action: 'pull'; revision: number };

const EXTEND_MS = 5 * 60_000;

export interface FocusPlan { cycle: FocusCycle; capture: boolean; closeAt: number | null }
export type FocusUpdate = { kind: 'initialize'; at: number; initial: FocusPlan | null }
  | { kind: 'change'; plan: FocusPlan };
export interface FocusSnapshot { cycle: FocusCycle; captured: ReadonlySet<string> }
export interface FocusRepository {
  current(): FocusSnapshot;
  timeSource(from: number, now: number): { cycle: FocusCycle; trackingStartedAt: number; closed: FocusSegment[] };
  update(plan: (current: FocusSnapshot | null) => FocusUpdate, capture: (previous: ReadonlySet<string>) => ReadonlySet<string>): FocusPlan | null;
}

export function elapsed(cycle: FocusCycle, trackingStartedAt: number, at: number): FocusSegment | null {
  if (cycle.phase === 'off') return null;
  const startedAt = Math.max(cycle.startedAt, trackingStartedAt);
  const endedAt = Math.min(at, cycle.endsAt);
  return startedAt < endedAt ? { phase: cycle.phase, startedAt, endedAt } : null;
}

export function parseCycle(value: unknown): FocusCycle {
  if (!checkSchema(FocusCycleSchema, value) || (value.phase !== 'off' && value.endsAt <= value.startedAt)) {
    throw new Error('专注循环状态无效。');
  }
  return value;
}

export function conflict(): never {
  throw new TaskServiceError('FOCUS_CONFLICT', '专注循环或待拉取内容已变化，请刷新。');
}

function enter(phase: Phase, minutes: FocusCycle['minutes'], revision: number, lastPulledAt: number, now: number): FocusPlan {
  const capture = phase === 'harvest';
  return { capture, closeAt: null, cycle: { phase, minutes, revision, lastPulledAt: capture ? now : lastPulledAt,
    startedAt: now, endsAt: now + minutes[phase] * 60_000 } };
}

export function initial(now: number): FocusPlan {
  return enter('harvest', { harvest: 10, focus: 40, rest: 5 }, 1, now, now);
}

/** 到点不改变状态：结束时间已过即为“已到点”，停留到用户操作为止。 */
export function transition(current: FocusCycle, intent: Intent, now: number): FocusPlan {
  const { minutes, lastPulledAt, phase } = current;
  const revision = current.revision + 1;
  if (intent.revision !== current.revision) conflict();
  if (intent.action === 'setMinutes') {
    return { capture: false, closeAt: null, cycle: { ...current, revision, minutes: { ...minutes, [intent.phase]: intent.minutes } } };
  }
  if (intent.action === 'enable') {
    if (phase !== 'off') conflict();
    return enter('harvest', minutes, revision, lastPulledAt, now);
  }
  if (phase === 'off') conflict();
  switch (intent.action) {
    case 'enter': return { ...enter(intent.phase, minutes, revision, lastPulledAt, now), closeAt: now };
    case 'extend': {
      // 已到点时从现在起重新计 5 分钟，不补算停留的时间。
      const due = now >= current.endsAt;
      return { capture: false, closeAt: due ? now : null, cycle: { ...current, revision,
        startedAt: due ? now : current.startedAt, endsAt: (due ? now : current.endsAt) + EXTEND_MS } };
    }
    case 'disable': return { capture: true, closeAt: now, cycle: { phase: 'off', revision, minutes, lastPulledAt: now } };
    case 'pull': return { capture: true, closeAt: null, cycle: { ...current, revision, lastPulledAt: now } };
  }
}
