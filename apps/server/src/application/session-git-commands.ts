import { Check } from 'typebox/value';
import { GitPathSchema, type GitDetail, type GitFile, type GitHistory, type GitPage, type GitPin, type GitWork } from '@multivac/contracts';
import { BrowserGitError, type BrowserGit } from './controlled-git-channel.js';
import { fail, parsePatch, utf8 } from './session-git-diff.js';

function fields(bytes: Buffer) {
  const values = utf8.decode(bytes).split('\0');
  if (values.pop() !== '') fail();
  return values;
}
export function oid(value: string) {
  return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value) ? value : fail();
}
export async function headOf(git: BrowserGit): Promise<GitWork['head']> {
  const head = await git(['rev-parse', '--verify', '--quiet', '--end-of-options', 'HEAD^{commit}'], true);
  const symbolic = await git(['symbolic-ref', '--quiet', 'HEAD'], true);
  const ref = utf8.decode(symbolic.stdout).replace(/\n$/u, '');
  if (!symbolic.code && !ref.startsWith('refs/heads/')) fail('UNSUPPORTED_REPOSITORY');
  const branch = symbolic.code ? null : ref.slice(11);
  if (!head.code) return { kind: 'commit', sha: oid(utf8.decode(head.stdout).trimEnd()), branch };
  if (!branch || !(await git(['show-ref', '--verify', '--quiet', ref], true)).code) fail('UNSUPPORTED_REPOSITORY');
  return { kind: 'unborn', branch };
}

async function log(git: BrowserGit, sha: string, offset: number, limit: number) {
  const data = fields((await git(['log', '--topo-order', '--no-ext-diff', '--no-textconv', '--no-show-signature', '--no-decorate', '--no-notes', '--no-patch', '-z',
    `--skip=${offset}`, `--max-count=${limit}`, '--format=%H%x00%an%x00%ae%x00%aI%x00%B', sha, '--'])).stdout);
  if (data.length % 5) fail();
  const rows = [];
  for (let i = 0; i < data.length; i += 5) {
    const sha = oid(data[i]!), author = data[i + 1]!, email = data[i + 2]!, message = data[i + 4]!;
    rows.push({ summary: { sha, author: author.slice(0, 320), email: email.slice(0, 320), authoredAt: data[i + 3]!, subject: message.split('\n', 1)[0]!.slice(0, 512) }, message,
      matches: (q: string) => [sha, author, email, message].some(value => value.toLowerCase().includes(q)) });
  }
  return rows;
}
export async function history(git: BrowserGit, head: GitWork['head'], page: GitPage): Promise<GitHistory> {
  const { root, query: search, limit, offset: start, ...pin } = page;
  const range = pin.mode === 'new' ? `${pin.base}..${pin.tip}` : pin.tip;
  const query = search.toLowerCase(), commits = [];
  let offset = start;
  const end = Math.min(10000, offset + 200);
  while (offset < end) {
    const batch = Math.min(50, end - offset);
    const rows = await log(git, range, offset, batch + 1);
    const available = offset + rows.length;
    for (const row of rows.slice(0, batch)) {
      offset++;
      if (row.matches(query)) commits.push(row.summary);
      if (commits.length === limit) break;
    }
    if (offset === available) return { kind: 'page', head, pin, commits, next: { kind: 'end' } };
    if (commits.length === limit) break;
  }
  return { kind: 'page', head, pin, commits, next: offset >= 10000 ? { kind: 'limit' } : { kind: 'more', offset } };
}

export async function describe(git: BrowserGit, pin: GitPin, sha: string) {
  if (sha.length !== pin.tip.length) fail('INVALID_REQUEST');
  const ancestor = async (tip: string) => (await git(['merge-base', '--is-ancestor', oid(sha), tip], true)).code === 0;
  if (!await ancestor(pin.tip) || (pin.mode === 'new' && await ancestor(pin.base))) fail('SELECTION_MISSING');
  const row = (await log(git, sha, 0, 1))[0];
  if (!row || row.summary.sha !== sha) fail('SELECTION_MISSING');
  const headers = utf8.decode((await git(['cat-file', 'commit', sha])).stdout).split('\n\n', 1)[0]!;
  const parents = headers.split('\n').filter(s => s.startsWith('parent ')).map(s => oid(s.slice(7)));
  const base: GitDetail['base'] = parents[0] ? { kind: parents.length > 1 ? 'firstParent' : 'parent', sha: parents[0] } : { kind: 'emptyTree' };
  const body = row.message.split('\n').slice(1).join('\n').trim();
  const clipped = Buffer.from(body).subarray(0, 32768).toString().replace(/\ufffd$/u, '');
  return { ...row.summary, body: clipped, messageLimited: clipped !== body, base };
}

const flags = ['--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=all', '--no-relative', '--find-renames=50%', '-l200', '--diff-algorithm=myers', '--raw', '--no-abbrev', '-z'];
const unified = ['--patch', '--unified=3', '--no-indent-heuristic', '--src-prefix=a/', '--dst-prefix=b/', '--output-indicator-new=+', '--output-indicator-old=-', '--output-indicator-context= '];
export type Comparison = { kind: 'unstaged' } | { kind: 'staged'; head: GitWork['head'] } | { kind: 'commit'; sha: string; base: GitDetail['base'] };
function command(source: Comparison, paths: string[], patch: boolean) {
  const options = [...flags, ...(patch ? unified : ['--numstat'])];
  const tail = ['--', ...paths];
  switch (source.kind) {
    case 'unstaged': return ['diff', ...options, ...tail];
    case 'staged': return ['diff', '--cached', ...options, ...(source.head.kind === 'commit' ? [source.head.sha] : []), ...tail];
    case 'commit': return [`--attr-source=${source.sha}`, 'diff-tree', '--no-commit-id', '-r', ...options, source.base.kind === 'emptyTree' ? '--root' : source.base.sha, source.sha, ...tail];
  }
}
function raw(bytes: Buffer, stats: boolean) {
  const parts = fields(bytes);
  let i = 0;
  const take = () => parts[i++] ?? fail();
  const records = [];
  while (parts[i]?.startsWith(':')) {
    const header = /^:(\d{6}) (\d{6}) ([a-f0-9]+) ([a-f0-9]+) ([A-Z])\d*$/u.exec(take());
    if (!header) fail();
    oid(header[3]!); oid(header[4]!);
    const status = header[5]!;
    const from = status === 'R' || status === 'C' ? take() : undefined;
    const path = take();
    const safe = [header[1], header[2]].every(mode => mode === '000000' || mode === '100644' || mode === '100755') && Check(GitPathSchema, path) && (from === undefined || Check(GitPathSchema, from));
    records.push({ status, from, path, safe });
  }
  const files: GitFile[] = [];
  const seen = new Set<string>();
  let unsupported = false;
  const conflicts = new Set(records.filter(r => r.status === 'U').map(r => r.path));
  for (const { status, path, from, safe } of records) {
    let stat: GitFile['stat'] = { kind: 'unknown', reason: 'unsupported' };
    if (stats) {
      const m = /^(\d+|-)\t(\d+|-)\t(.*)$/su.exec(take());
      if (!m || (from === undefined ? m[3] !== path : m[3] !== '' || take() !== from || take() !== path)) fail();
      stat = m[1] === '-' && m[2] === '-' ? { kind: 'binary' } : { kind: 'text', additions: Number(m[1]), deletions: Number(m[2]) };
    }
    if (stats && seen.has(path)) fail();
    seen.add(path);
    if (!safe || conflicts.has(path)) unsupported = true;
    else if (status === 'R' && from) files.push({ status, path, from, stat });
    else if (status === 'M' || status === 'A' || status === 'D') files.push({ status, path, stat });
    else unsupported = true;
  }
  if (i !== parts.length) fail();
  return { files, unsupported };
}
export async function candidates(git: BrowserGit) {
  return raw((await git(['diff-files', '--raw', '-z', '--no-abbrev', '--no-renames', '--ignore-submodules=all', '--'])).stdout, false);
}
export async function others(git: BrowserGit) {
  return fields((await git(['ls-files', '--others', '--exclude-standard', '-z', '--'])).stdout);
}
export async function changes(git: BrowserGit, source: Comparison, paths: string[] = []) {
  return raw((await git(command(source, paths, false))).stdout, true);
}
export async function patch(git: BrowserGit, source: Comparison, file: GitFile) {
  if (file.stat.kind === 'binary') return { kind: 'binary' } as const;
  const paths = file.status === 'R' ? [file.from, file.path] : [file.path];
  let bytes: Buffer;
  try { bytes = (await git(command(source, paths, true))).stdout; } catch (error) {
    if (error instanceof BrowserGitError && error.reason === 'LIMIT') return { kind: 'tooLarge' } as const;
    throw error;
  }
  const separator = bytes.indexOf('\0\0');
  if (separator < 0) fail('STALE');
  const { files, unsupported } = raw(bytes.subarray(0, separator + 1), false);
  const only = files[0];
  if (unsupported || files.length !== 1 || !only || only.path !== file.path || only.status !== file.status || (only.status === 'R' && (file.status !== 'R' || only.from !== file.from))) fail('STALE');
  return parsePatch(bytes.subarray(separator + 2));
}
