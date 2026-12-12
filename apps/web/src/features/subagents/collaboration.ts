import type { AssistantCommandAnchor, SubagentListItem } from '@multivac/contracts';
import type { AssistantGroupedTimelineItem } from '../assistant/tool-executions.js';
import { SUBAGENT_STATES } from './subagent-labels.js';

export const sections = [['running', '执行中'], ['failed', '失败'], ['completed', '已完成']] as const;
export const modes = { read: '只读', write: '分工写', execute: '执行' } as const;

export function phase(item: SubagentListItem) {
  if (!item.stopConfirmed) return 'running';
  return item.status === 'succeeded' ? 'completed' : 'failed';
}

export function statusLabel(item: SubagentListItem) {
  if (!item.stopConfirmed && item.status !== 'running' && item.status !== 'preparing' && item.status !== 'stopping') return '停止待核对';
  return SUBAGENT_STATES[item.status];
}

export function partition(items: readonly SubagentListItem[]) {
  const groups: Record<typeof sections[number][0], SubagentListItem[]> = { running: [], failed: [], completed: [] };
  for (const item of items) groups[phase(item)].push(item);
  return groups;
}

/** 仅合并连续且有相同批次标识的记录。 */
export function batches(items: readonly SubagentListItem[]) {
  const result: SubagentListItem[][] = [];
  for (const item of items) {
    const last = result.at(-1);
    if (item.batchId && last?.[0]?.batchId === item.batchId && last[0].parentCommandId === item.parentCommandId) last.push(item);
    else result.push([item]);
  }
  return result;
}

/** 插入消息会把同一命令拆成多段；优先按调用定位，工具尚未同步时才退到命令锚点。 */
export function collaboration(items: readonly SubagentListItem[], timeline: readonly AssistantGroupedTimelineItem[],
  anchors: readonly AssistantCommandAnchor[], activeCommandId: string | null) {
  const byCall = new Map<string, number>();
  const byCommand = new Map<string, number>();
  const byEntry = new Map(anchors.map(anchor => [anchor.runtimeEntryId, anchor.commandId]));
  timeline.forEach((entry, index) => {
    if (entry.kind === 'trace') {
      if (entry.commandId) byCommand.set(entry.commandId, index);
      for (const tool of entry.tools) byCall.set(tool.toolCallId, index);
    } else if (entry.message.role === 'user') {
      const command = entry.message.commandId ?? byEntry.get(entry.message.runtimeEntryId);
      if (command) byCommand.set(command, index);
    }
  });
  const after = new Map<number, SubagentListItem[]>();
  const current: SubagentListItem[] = [];
  const calls = new Set<string>();
  for (const item of [...items].reverse()) {
    if (item.parentCommandId === activeCommandId) current.push(item);
    const index = byCall.get(item.parentToolCallId) ?? byCommand.get(item.parentCommandId);
    if (index === undefined) continue;
    calls.add(item.parentToolCallId);
    const group = after.get(index) ?? [];
    group.push(item);
    after.set(index, group);
  }
  return { after, current, calls };
}
