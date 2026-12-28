import type { SubagentListItem } from '@multivac/contracts';
import { isNested, nestSubagents } from './subagent-tree.js';

/** 同一次委派动作产生的子智能体：同一父会话、同一命令下明确的同一批次。 */
export interface SubagentBatch { key: string; items: SubagentListItem[] }

/** 按委派动作分组，组与组内均保留输入顺序；第二层并入所属第一层的组，不另成一次委派。 */
export function groupSubagents(items: readonly SubagentListItem[]): SubagentBatch[] {
  const groups = new Map<string, SubagentListItem[]>();
  let upper: { sessionId: string; members: SubagentListItem[] } | undefined;
  for (const item of nestSubagents(items)) {
    if (isNested(item) && upper?.sessionId === item.parentSessionId) { upper.members.push(item); continue; }
    // 服务端在没有 turnRef 时用命令 ID 填充批次；一条命令可能包含多轮委派。
    const { parentSessionId, parentCommandId, batchId } = item;
    const key = batchId && batchId !== parentCommandId
      ? JSON.stringify([parentSessionId, parentCommandId, batchId])
      : JSON.stringify([item.id]);
    const members = groups.get(key) ?? [];
    members.push(item);
    groups.set(key, members);
    upper = { sessionId: item.sessionId, members };
  }
  return [...groups].map(([key, members]) => ({ key, items: members }));
}
