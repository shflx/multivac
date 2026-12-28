import type { SubagentListItem } from '@multivac/contracts';

/** 旧记录没有层级和根身份：按第一层处理，根身份取直接父级。 */
export const isNested = (item: SubagentListItem) => item.depth === 2;
export const rootSessionId = (item: SubagentListItem) => item.rootSessionId ?? item.parentSessionId;
export const rootCommandId = (item: SubagentListItem) => item.rootCommandId ?? item.parentCommandId;

export const subagentHeading = (item: SubagentListItem) => item.title?.trim() || item.goal;

/** 第二层所属的第一层；第一层或上级记录不在列表中时为 undefined。 */
export function upperOf(item: SubagentListItem, items: readonly SubagentListItem[]) {
  return isNested(item) ? items.find(candidate => candidate.sessionId === item.parentSessionId) : undefined;
}

/** 第二层的来源说明；第一层为空串，沿用单层界面。 */
export function levelNote(item: SubagentListItem, items: readonly SubagentListItem[]) {
  if (!isNested(item)) return '';
  const upper = upperOf(item, items);
  return upper ? `第二层，由 ${upper.agent.name}「${subagentHeading(upper)}」委派` : '第二层，上级记录未读取';
}

/** 第二层紧跟所属第一层，各层保持输入顺序；上级不在列表中的第二层留在原位，不丢弃。 */
export function nestSubagents(items: readonly SubagentListItem[]): SubagentListItem[] {
  const sessions = new Set(items.map(item => item.sessionId));
  const nested = new Map<string, SubagentListItem[]>();
  const top: SubagentListItem[] = [];
  for (const item of items) {
    if (!isNested(item) || !sessions.has(item.parentSessionId)) { top.push(item); continue; }
    const siblings = nested.get(item.parentSessionId);
    if (siblings) siblings.push(item);
    else nested.set(item.parentSessionId, [item]);
  }
  return top.flatMap(item => [item, ...nested.get(item.sessionId) ?? []]);
}
