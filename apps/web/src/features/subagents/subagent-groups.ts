import type { SubagentListItem } from '@multivac/contracts';

/** 同一次委派动作产生的子智能体：同一父会话、同一命令下明确的同一批次。 */
export interface SubagentBatch { key: string; items: SubagentListItem[] }

/** 按委派动作分组，组与组内均保留输入顺序。 */
export function groupSubagents(items: readonly SubagentListItem[]): SubagentBatch[] {
  const groups = new Map<string, SubagentListItem[]>();
  for (const item of items) {
    // 服务端在没有 turnRef 时用命令 ID 填充批次；一条命令可能包含多轮委派。
    const { parentSessionId, parentCommandId, batchId } = item;
    const key = batchId && batchId !== parentCommandId
      ? JSON.stringify([parentSessionId, parentCommandId, batchId])
      : JSON.stringify([item.id]);
    const members = groups.get(key);
    if (members) members.push(item);
    else groups.set(key, [item]);
  }
  return [...groups].map(([key, members]) => ({ key, items: members }));
}
