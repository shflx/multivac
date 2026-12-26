import { FocusCycleSchema, type FocusCycle, type FocusControl } from '@multivac/contracts';
import { checkSchema } from './validation.js';
import { TaskServiceError } from './tasks/task-error.js';

type Phase = Exclude<FocusCycle['phase'], 'off'>;
type Intent = FocusControl | { action: 'pull'; revision: number };

const EXTEND_MS = 5 * 60_000;

export interface FocusPlan { cycle: FocusCycle; capture: boolean }
export interface FocusSnapshot { cycle: FocusCycle; captured: ReadonlySet<string> }
export interface FocusRepository {
  current(): FocusSnapshot;
  update(plan: (current: FocusSnapshot | null) => FocusPlan | null, capture: (previous: ReadonlySet<string>) => ReadonlySet<string>): FocusPlan | null;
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
  return { capture, cycle: { phase, minutes, revision, lastPulledAt: capture ? now : lastPulledAt,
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
    return { capture: false, cycle: { ...current, revision, minutes: { ...minutes, [intent.phase]: intent.minutes } } };
  }
  if (intent.action === 'enable') {
    if (phase !== 'off') conflict();
    return enter('harvest', minutes, revision, lastPulledAt, now);
  }
  if (phase === 'off') conflict();
  switch (intent.action) {
    case 'enter': return enter(intent.phase, minutes, revision, lastPulledAt, now);
    case 'extend': {
      // 已到点时从现在起重新计 5 分钟，不补算停留的时间。
      const due = now >= current.endsAt;
      return { capture: false, cycle: { ...current, revision,
        startedAt: due ? now : current.startedAt, endsAt: (due ? now : current.endsAt) + EXTEND_MS } };
    }
    case 'disable': return { capture: true, cycle: { phase: 'off', revision, minutes, lastPulledAt: now } };
    case 'pull': return { capture: true, cycle: { ...current, revision, lastPulledAt: now } };
  }
}
