import { swapColumns, type ProjectTerminal } from '@multivac/contracts';
import type { TerminalColumns } from '../terminals/terminals-provider.js';

/** 并排栏位中终端的标识，与会话 id 区分。 */
export function terminalKey(terminalId: string): string {
  return `terminal:${terminalId}`;
}

export function isTerminalKey(key: string | null): boolean {
  return key !== null && key.startsWith('terminal:');
}

export function columnTerminalId(key: string | null): string | null {
  return key && isTerminalKey(key) ? key.slice('terminal:'.length) : null;
}

interface ColumnLayout {
  parallelCount: number;
  parallelIds: string[];
  terminalColumns: TerminalColumns;
  liveTerminals: readonly Pick<ProjectTerminal, 'terminalId' | 'createdAt'>[];
  isRecent: boolean;
}

export function presentColumns({ parallelCount, parallelIds, terminalColumns, liveTerminals, isRecent }: ColumnLayout) {
  const columnKeys: (string | null)[] = [];
  const placedIds = new Set(Object.entries(terminalColumns).filter(([column]) => Number(column) < parallelCount).map(([, id]) => id));
  const pendingSessions = [...parallelIds];
  const spareTerminals = (isRecent ? [] : liveTerminals).filter((item) => !placedIds.has(item.terminalId))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((item) => terminalKey(item.terminalId));
  for (let column = 0; column < parallelCount; column += 1) {
    const terminalId = terminalColumns[column];
    const placed = terminalId && liveTerminals.some((item) => item.terminalId === terminalId) && !columnKeys.includes(terminalKey(terminalId));
    if (placed) columnKeys.push(terminalKey(terminalId));
    else if (pendingSessions.length) columnKeys.push(pendingSessions.shift()!);
    else if (spareTerminals.length) columnKeys.push(spareTerminals.shift()!);
    else if (isRecent) columnKeys.push(null);
  }
  // 最近只接回用户打开的终端。显式分栏时保留前面的空位，末尾空位不显示。
  while (columnKeys.length && columnKeys.at(-1) === null) columnKeys.pop();
  return columnKeys;
}

/** 先交换可见对象，再一次拆回共享会话顺序和本窗口终端位置。 */
export function projectSwap(layout: ColumnLayout, from: number, to: number) {
  const before = presentColumns(layout);
  const order = swapColumns(before, from, to);
  if (order === before || !before[from] || !before[to]) return null;

  const visible = order.filter((key): key is string => key !== null && !isTerminalKey(key));
  const slots = visible.every((id, i) => id === layout.parallelIds[i])
    ? layout.parallelIds : [...visible, ...layout.parallelIds.slice(visible.length)];
  let terminals = layout.terminalColumns;
  if (isTerminalKey(before[from]!) || isTerminalKey(before[to]!)) {
    // 移动终端时固定自动补位的终端；保留并排数以外未参与交换的记录。
    const next: Record<number, string> = Object.fromEntries(Object.entries(terminals)
      .filter(([pos, id]) => Number(pos) >= layout.parallelCount && !order.includes(terminalKey(id))));
    order.forEach((key, i) => {
      const id = columnTerminalId(key);
      if (id) next[i] = id;
    });
    terminals = next;
  }
  // 最近可能含空洞，例如 [A, null, T] 不能表示为 [T, null, A]。
  const replay = presentColumns({ ...layout, parallelIds: slots, terminalColumns: terminals });
  if (order.length !== replay.length || order.some((key, i) => key !== replay[i])) return null;
  return { slots, terminals };
}
