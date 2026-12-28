import type { SubagentListItem } from '@multivac/contracts';
import { isNested } from '../subagents/subagent-tree.js';
import { groupSubagents, type SubagentBatch } from '../subagents/subagent-groups.js';
import type { PresentedTaskEvent } from './task-event-presentation.js';

/** 进展时间线上的一项：任务事件，或一次委派动作（以最早一项的创建时间为委派时间）。 */
export type TaskActivityEntry =
  | { kind: 'event'; event: PresentedTaskEvent }
  | { kind: 'subagents'; group: SubagentBatch; at: string };

export interface TaskActivityTimeline {
  /** 与进展同为时间倒序。 */
  entries: TaskActivityEntry[];
  /** 没有可用创建时间的委派：无法与进展比较先后，单独列出，不推测位置。 */
  untimed: SubagentBatch[];
}

const timeOf = (value: string) => Date.parse(value);

/** 组内最早一项的创建时间；都无法解析时为 null。第一层时间缺失时不用第二层推测。 */
function batchTime(items: readonly SubagentListItem[]): { at: string; time: number } | null {
  let earliest: { at: string; time: number } | null = null;
  for (const item of items) {
    if (isNested(item) && !isNested(items[0]!)) continue;
    const time = timeOf(item.createdAt);
    if (!Number.isNaN(time) && (!earliest || time < earliest.time)) earliest = { at: item.createdAt, time };
  }
  return earliest;
}

/**
 * 把委派按创建时间插入进展（均为时间倒序）：放在第一条更早的进展之前，同一时刻时进展在上。
 * 进展只读取了最近一段时（loadedUntil 为已读取的最早记录时间），早于这段的委派属于更早历史，
 * 读到那里之前不显示，避免把它排到尚未读取的进展之前。时间无法解析的进展保持原位，不参与比较。
 */
export function placeSubagentsInActivity(events: readonly PresentedTaskEvent[], subagents: readonly SubagentListItem[], loadedUntil: string | null): TaskActivityTimeline {
  const untimed: SubagentBatch[] = [];
  const timed: { group: SubagentBatch; at: string; time: number }[] = [];
  for (const group of groupSubagents(subagents)) {
    const time = batchTime(group.items);
    if (time) timed.push({ group, ...time });
    else untimed.push(group);
  }
  // 稳定排序：同一时刻的委派保持接口返回的先后。
  timed.sort((left, right) => right.time - left.time);

  // 尚有更早进展时，以已读取的最早记录为界；该时间不可用时退回到已展示的最早可比进展，仍没有则全部暂缓。
  let boundary = -Infinity;
  if (loadedUntil !== null) {
    const parsed = timeOf(loadedUntil);
    const visible = events.map(item => timeOf(item.occurredAt)).filter(time => !Number.isNaN(time));
    boundary = !Number.isNaN(parsed) ? parsed : visible.length ? Math.min(...visible) : Infinity;
  }

  const entries: TaskActivityEntry[] = [];
  let next = 0;
  // 放入所有满足条件的委派；左侧是最新的，遇到第一个不满足的即停。
  const pushWhile = (keep: (time: number) => boolean) => {
    while (next < timed.length && keep(timed[next]!.time)) {
      const { group, at } = timed[next++]!;
      entries.push({ kind: 'subagents', group, at });
    }
  };
  for (const event of events) {
    const time = timeOf(event.occurredAt);
    if (!Number.isNaN(time)) pushWhile(at => at > time);
    const previous = entries.at(-1);
    if (previous?.kind === 'event' && previous.event.text === event.text) previous.event.count += event.count;
    else entries.push({ kind: 'event', event: { ...event } });
  }
  // 比全部已展示进展都早的委派：仍在已读取范围内的排在末尾，其余属于尚未读取的历史。
  pushWhile(at => at >= boundary);
  return { entries, untimed };
}
