import type { GIT_ERRORS, GitDiff, GitFile, GitHunk } from '@multivac/contracts';

export class GitQueryError extends Error {
  constructor(readonly code: keyof typeof GIT_ERRORS) { super(code); }
}
export function fail(code: keyof typeof GIT_ERRORS = 'READ_FAILED'): never { throw new GitQueryError(code); }
export const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
type Patch = GitDiff['patch'];

function bounded(hunks: GitHunk[]): Patch {
  let bytes = 0, lines = 0, serialized = 0;
  for (const [i, h] of hunks.entries()) {
    bytes += Buffer.byteLength(h.heading);
    serialized += Buffer.byteLength(JSON.stringify(h));
    lines += h.lines.length;
    if (i >= 200 || lines > 3000 || serialized > 950000 || h.lines.some(line => {
      const length = Buffer.byteLength(line.text);
      bytes += length + 1;
      return length > 16384;
    }) || bytes > 262144) return i ? { kind: 'text', hunks: hunks.slice(0, i), truncated: true } : { kind: 'tooLarge' };
  }
  return { kind: 'text', hunks, truncated: false };
}

export function additions(bytes: Buffer): { stat: GitFile['stat']; patch: Patch } {
  if (bytes.includes(0)) return { stat: { kind: 'binary' }, patch: { kind: 'binary' } };
  let text: string;
  try { text = utf8.decode(bytes); } catch { return { stat: { kind: 'unknown', reason: 'unsupported' }, patch: { kind: 'unsupportedEncoding' } }; }
  const parts = text.split('\n');
  const trailing = !parts.at(-1);
  if (trailing) parts.pop();
  const stat = { kind: 'text', additions: parts.length, deletions: 0 } as const;
  if (parts.length > 3000 || bytes.length > 262144) return { stat, patch: { kind: 'tooLarge' } };
  return { stat, patch: bounded(parts.length ? [{ oldStart: 0, oldCount: 0, newStart: 1, newCount: parts.length, heading: '',
    lines: parts.map((text, i) => ({ kind: 'add', text, noNewline: !trailing && i === parts.length - 1 })) }] : []) };
}

export function parsePatch(bytes: Buffer): Patch {
  let text: string;
  try { text = utf8.decode(bytes); } catch { return { kind: 'unsupportedEncoding' }; }
  if (!text.startsWith('diff --git ') || !text.endsWith('\n') || text.includes('\ndiff --git ')) fail();
  if (text.includes('\0')) return { kind: 'binary' };
  const hunks: GitHunk[] = [];
  let old = 0, next = 0;
  for (const raw of text.slice(0, -1).split('\n')) {
    if (raw.startsWith('@@')) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/su.exec(raw);
      if (!match || old || next) fail();
      old = Number(match[2] ?? 1); next = Number(match[4] ?? 1);
      hunks.push({ oldStart: Number(match[1]), oldCount: old, newStart: Number(match[3]), newCount: next, heading: match[5]!, lines: [] });
      continue;
    }
    const h = hunks.at(-1);
    if (!h) continue;
    if (raw.startsWith('\\ ')) {
      const previous = h.lines.at(-1);
      if (!previous || previous.noNewline) fail();
      previous.noNewline = true;
      continue;
    }
    const kind = raw[0] === '+' ? 'add' : raw[0] === '-' ? 'delete' : raw[0] === ' ' ? 'context' : fail();
    if ((kind !== 'add' && --old < 0) || (kind !== 'delete' && --next < 0)) fail();
    h.lines.push({ kind, text: raw.slice(1), noNewline: false });
  }
  if (old || next) fail();
  return hunks.length ? bounded(hunks) : { kind: 'metadataOnly' };
}
