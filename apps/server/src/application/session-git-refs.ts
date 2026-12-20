import { isUtf8 } from 'node:buffer';
import { Check } from 'typebox/value';
import { GitRefSchema, type GitBranches, type GitBranchQuery, type GitHistory, type GitPin, type GitWork } from '@multivac/contracts';
import type { BrowserGit } from './controlled-git-channel.js';
import { oid } from './session-git-commands.js';
import { fail, utf8 } from './session-git-diff.js';

type Head = GitWork['head'];
const current = (head: Head) => head.branch && `refs/heads/${head.branch}`;
const format = '%(refname)%00%(objectname)%00%(objecttype)%00%(symref)%00%(committerdate:unix)%00%(worktreepath)%00';

async function enumerate(git: BrowserGit, head: Head, only?: string) {
  const patterns = only ? [only] : ['refs/heads/', 'refs/remotes/'];
  const { stdout } = await git(['for-each-ref', `--format=${format}`, ...patterns]);
  let cursor = 0;
  const field = () => {
    const end = stdout.indexOf(0, cursor);
    if (end < 0) fail();
    const bytes = stdout.subarray(cursor, end);
    cursor = end + 1;
    return bytes;
  };
  const records = [];
  while (cursor < stdout.length) {
    // 工作树路径可能含换行或非 UTF-8 字节，只判断是否检出。
    const name = field(), hash = field(), type = field(), symbolic = field(), date = field();
    const checkedOut = field().length > 0;
    if (stdout[cursor++] !== 10) fail();
    if (symbolic.length || type.toString() !== 'commit' || !isUtf8(name)) continue;
    const ref = name.toString();
    if ((only && only !== ref) || !Check(GitRefSchema, ref)) continue;
    const local = ref.startsWith('refs/heads/'), active = current(head) === ref;
    const time = Number(date.toString());
    if (!Number.isSafeInteger(time)) fail();
    const row = { ref, tip: oid(hash.toString()), elsewhere: local && checkedOut && !active };
    records.push({ row, name, local, active, time });
  }
  return records;
}

export async function branches(git: BrowserGit, head: Head, input: GitBranchQuery): Promise<GitBranches> {
  const records = await enumerate(git, head);
  const active = records.find(r => r.active)?.row;
  if (head.kind === 'commit' && head.branch && active?.tip !== head.sha) fail('STALE');
  const selected = input.ref ? records.find(r => r.row.ref === input.ref)?.row ?? fail('REF_MISSING') : active ?? null;
  const query = input.query.toLowerCase();
  const group = (local: boolean) => {
    const matches = records.filter(r => r.local === local && r.row.ref.slice(local ? 11 : 13).toLowerCase().includes(query));
    matches.sort((a, b) => Number(b.active) - Number(a.active) || b.time - a.time || a.name.compare(b.name));
    return { items: matches.slice(0, 50).map(r => r.row), total: matches.length };
  };
  return { head, selected, local: group(true), remote: group(false) };
}

export async function verifyPin(git: BrowserGit, head: Head, pin: GitPin) {
  if (!pin.ref) {
    if (head.kind !== 'commit' || head.branch !== null || head.sha !== pin.tip) fail('STALE');
    return;
  }
  const [target] = await enumerate(git, head, pin.ref);
  if (target?.row.tip !== pin.tip) fail('STALE');
  if (pin.mode === 'new' && (head.kind !== 'commit' || head.sha !== pin.base || target.active)) fail('STALE');
}

export async function compare(git: BrowserGit, head: Head, pin: GitPin): Promise<NonNullable<GitHistory['comparison']>> {
  if (!pin.ref || current(head) === pin.ref || head.kind === 'unborn') return { kind: 'none' };
  const range = `${head.sha}...${pin.tip}`;
  const counts = await git(['rev-list', '--left-right', '--count', '--max-count=10001', range, '--']);
  const match = /^(\d+)\s+(\d+)$/u.exec(utf8.decode(counts.stdout).trim()) ?? fail();
  const behind = Number(match[1]), ahead = Number(match[2]);
  if (!Number.isSafeInteger(behind) || !Number.isSafeInteger(ahead)) fail();
  if (behind + ahead > 10000) return { kind: 'limited' };
  const result = await git(['merge-base', head.sha, pin.tip], true);
  return { kind: 'exact', behind, ahead, ancestor: result.code === 1 ? null : oid(utf8.decode(result.stdout).trim()) };
}
