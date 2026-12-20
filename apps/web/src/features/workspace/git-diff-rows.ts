import type { GitHunk } from '@multivac/contracts';

type Line = GitHunk['lines'][number];
export type DiffLine = Line & { old: number | null; next: number | null; mark?: [number, number] };
export type Pair = { left: DiffLine | null; right: DiffLine | null };

function mark(left: DiffLine, right: DiffLine) {
  const a = Array.from(left.text), b = Array.from(right.text);
  let start = 0, end = 0;
  const n = Math.min(a.length, b.length);
  while (start < n && a[start] === b[start]) start++;
  while (start + end < n && a.at(-1 - end) === b.at(-1 - end)) end++;
  if (!start && !end) return;
  const prefix = a.slice(0, start).join('').length, suffix = a.slice(a.length - end).join('').length;
  left.mark = [prefix, left.text.length - suffix]; right.mark = [prefix, right.text.length - suffix];
}

export function pairRows(hunk: GitHunk) {
  let old = hunk.oldStart, next = hunk.newStart;
  const lines: DiffLine[] = hunk.lines.map(line => ({ ...line, old: line.kind === 'add' ? null : old++, next: line.kind === 'delete' ? null : next++ }));
  const pairs: Pair[] = [];
  for (let i = 0; i < lines.length;) {
    const line = lines[i]!;
    if (line.kind === 'context') { pairs.push({ left: line, right: line }); i++; continue; }
    const removed = [], added = [];
    while (lines[i]?.kind === 'delete') removed.push(lines[i++]!);
    while (lines[i]?.kind === 'add') added.push(lines[i++]!);
    for (let j = 0; j < Math.max(removed.length, added.length); j++) {
      const left = removed[j] ?? null, right = added[j] ?? null;
      if (left && right) mark(left, right);
      pairs.push({ left, right });
    }
  }
  return { lines, pairs };
}
