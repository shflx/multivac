import { Fragment, memo } from 'react';
import type { GitDiff, GitHunk } from '@multivac/contracts';
import { pairRows, type DiffLine } from './git-diff-rows.js';
import { highlightFileLines, type SyntaxPart } from './file-syntax.js';

function highlight(path: string, lines: DiffLine[]) {
  const result = new Map<DiffLine, SyntaxPart[]>();
  const text = lines.map(l => l.text).join('\n');
  if (lines.length > 1000 || text.length > 65536) return result;
  try { highlightFileLines(path, text)?.forEach((parts, i) => result.set(lines[i]!, parts)); } catch { result.clear(); }
  return result;
}
function code(line: DiffLine, parts?: SyntaxPart[]) {
  let offset = 0;
  return (parts ?? [{ text: line.text, scopes: [] }]).map(({ text, scopes }, i) => {
    const start = offset; offset += text.length;
    const [a, b] = line.mark ?? [0, 0];
    const from = Math.max(a - start, 0), to = Math.min(b - start, text.length);
    return <span className={scopes.join(' ')} key={i}>{from < to ? <>{text.slice(0, from)}<mark>{text.slice(from, to)}</mark>{text.slice(to)}</> : text}</span>;
  });
}
function Hunk({ path, hunk, split }: { path: string; hunk: GitHunk; split: boolean }) {
  const { lines, pairs } = pairRows(hunk);
  const old = highlight(path, lines.filter(l => l.old !== null)), next = highlight(path, lines.filter(l => l.next !== null));
  function cell(line: DiffLine | null, side: 'left' | 'right' | 'both') {
    if (!line) return <div className="git-gap" />;
    return <div className={`git-line ${line.kind}`}>
      {side !== 'right' && <i>{line.old}</i>}{side !== 'left' && <i>{line.next}</i>}<i>{line.kind === 'add' ? '+' : line.kind === 'delete' ? '−' : ' '}</i>
      <code>{code(line, (side === 'left' || line.next === null ? old : next).get(line))}{line.noNewline && <small> ↵ 文件末尾无换行</small>}</code>
    </div>;
  }
  return <><div className="git-hunk">@@ −{hunk.oldStart},{hunk.oldCount} +{hunk.newStart},{hunk.newCount} @@{hunk.heading}</div>
    {split ? pairs.map(({ left, right }, i) => <div key={i} className="git-pair">{cell(left, 'left')}{cell(right, 'right')}</div>)
      : lines.map((line, i) => <Fragment key={i}>{cell(line, 'both')}</Fragment>)}</>;
}
const labels = { binary: '二进制文件，不显示文本差异。', tooLarge: '差异过大，超过展示上限。', unsupportedEncoding: '不支持此文件编码。', metadataOnly: '仅文件名或权限变化，没有文本差异。' };
export const GitDiffView = memo(function GitDiffView({ diff, split }: { diff: GitDiff; split: boolean }) {
  const { patch, file } = diff;
  if (patch.kind !== 'text') return <p className="git-note">{labels[patch.kind]}</p>;
  return <div className="git-code" data-mode={split ? 'split' : 'unified'}>
    {!patch.hunks.length && <p className="git-note">空文件</p>}
    {patch.hunks.map((hunk, i) => <Hunk key={i} path={file.path} hunk={hunk} split={split} />)}
    {patch.truncated && <p className="git-note">已达到展示上限，仅显示前面的完整差异块。</p>}
  </div>;
});
