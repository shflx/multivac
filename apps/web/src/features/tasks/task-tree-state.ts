import type { Task } from '@multivac/contracts';

/**
 * 只把实际加载并能归入可见展开路径的子任务缩进；稳定身份全局去重。
 * 父任务也在列表中时，子任务只在父任务展开后缩进出现，折叠时不作为顶层行，避免展开时同一行从顶层跳进下一层。
 */
export function taskTreeRows(visible: readonly string[], cache: ReadonlyMap<string, Task>, expanded: ReadonlySet<string>, children: ReadonlyMap<string, readonly string[]>) {
  const matching = new Set(visible);
  const members = new Set(visible);
  const queue = [...visible];
  const nested = new Map<string, string[]>();
  for (let index = 0; index < queue.length; index++) {
    const id = queue[index]!;
    if (!expanded.has(id)) continue;
    const ids = (children.get(id) ?? []).filter((child) => cache.get(child)?.parentTaskId === id);
    nested.set(id, ids);
    for (const child of ids) if (!members.has(child)) { members.add(child); queue.push(child); }
  }
  const isNested = (id: string) => {
    const parent = cache.get(id)?.parentTaskId;
    return !!parent && members.has(parent) && !!nested.get(parent)?.includes(id);
  };
  // 父任务在列表中却未把它展开出来的子任务暂不显示；沿父链成环的损坏关系仍作为顶层行，避免整组消失。
  const underListedParent = (id: string) => {
    const seenParents = new Set([id]);
    for (let parent = cache.get(id)?.parentTaskId; parent && members.has(parent); parent = cache.get(parent)?.parentTaskId) {
      if (seenParents.has(parent)) return false;
      seenParents.add(parent);
      if (!cache.get(parent)?.parentTaskId || !members.has(cache.get(parent)!.parentTaskId!)) return true;
    }
    return false;
  };
  const hidden = (id: string) => !isNested(id) && underListedParent(id);
  const roots = [...members].filter((id) => !isNested(id) && !hidden(id));
  // 损坏或在途交错的关系也不能造成递归溢出或让整个集合消失。
  const stack = [...roots, ...[...members].filter((id) => !hidden(id))].reverse().map((id) => ({ id, depth: 0 }));
  const seen = new Set<string>();
  const rows: { id: string; depth: number; context: boolean }[] = [];
  while (stack.length) {
    const row = stack.pop()!;
    if (seen.has(row.id) || !cache.has(row.id)) continue;
    seen.add(row.id);
    rows.push({ ...row, context: !matching.has(row.id) });
    const ids = nested.get(row.id) ?? [];
    for (let index = ids.length - 1; index >= 0; index--) stack.push({ id: ids[index]!, depth: row.depth + 1 });
  }
  return rows;
}
