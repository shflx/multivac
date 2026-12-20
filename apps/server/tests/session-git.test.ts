import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ControlledGitChannel } from '../src/application/controlled-git-channel.js';
import { SessionGitService } from '../src/application/session-git-service.js';
import { SessionFilesService } from '../src/application/session-files-service.js';
import { createSessionGitRequestHandler } from '../src/adapters/http/session-git-routes.js';

const native = { skip: process.platform !== 'darwin' };
const signal = new AbortController().signal;
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'git-browser-'));
  const channel = new ControlledGitChannel();
  t.after(async () => { await channel.dispose(); rmSync(root, { recursive: true, force: true }); });
  const session = (id: string) => ({ kind: 'work' as const, workingDirectory: { kind: 'project-mounted' as const, path: id }, archivedAt: null });
  const files = new SessionFilesService({ get: session }, join(root, 'private'));
  const api = new SessionGitService({ channel, session, files, protectedPaths: [join(root, 'private')], managed: id => id === 'task' });
  const git = (...args: string[]) => execFileSync('/usr/bin/git', ['--no-optional-locks', '-c', 'user.name=Test', '-c', 'user.email=test@localhost', ...args],
    { cwd: root, env: { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).toString().trim();
  const write = (path: string, data: string) => writeFileSync(join(root, path), data);
  const page = { root, query: '', offset: 0, limit: 1 };
  const work = () => api.work(root, { root }, signal);
  const diff = (group: 'unstaged' | 'staged' | 'untracked', path: string) => api.diff(root, { root, source: 'work', group, path }, signal);
  return { root, git, write, api, work, diff, page };
}

test('只认工作会话自身仓库根；空仓库可以浏览暂存区和未跟踪文件', native, async t => {
  const { root, api, git, write, work, page, diff } = fixture(t);
  await assert.rejects(work(), { code: 'NOT_REPOSITORY' });
  await assert.rejects(api.work('task', { root }, signal), { code: 'SESSION_UNAVAILABLE' });
  git('init', '-b', 'main');
  const sub = join(root, 'child'); mkdirSync(sub);
  await assert.rejects(api.work(sub, { root: sub }, signal), { code: 'NOT_REPOSITORY' });
  assert.equal((await api.history(root, page, signal)).kind, 'empty');
  assert.deepEqual((await work()).rows, []);
  write('a', 'new'); git('add', 'a'); write(':(glob)*', 'extra');
  assert.deepEqual((await work()).rows.map(r => r.group), ['staged', 'untracked']);
  assert.equal((await diff('staged', 'a')).patch.kind, 'text');
  const result = await diff('untracked', ':(glob)*');
  assert.equal(result.patch.kind, 'text'); assert.equal(result.patch.hunks[0].lines[0].noNewline, true);
  for (const path of ['../secret', '.Git/config', '/a', 'x\ny', 'a/../b']) await assert.rejects(diff('staged', path), { code: 'INVALID_REQUEST' });
  rmSync(join(root, ':(glob)*')); await assert.rejects(diff('untracked', ':(glob)*'), { code: 'STALE' });
});

test('两组同名、移动、删除、二进制、链接与外部 diff；索引、引用、对象和工作树保持不变', native, async t => {
  const { root, git, write, work, diff } = fixture(t);
  git('init', '-b', 'main');
  for (const name of ['src', 'old', 'gone']) write(name, 'baseline\n');
  git('add', '.'); git('commit', '-qm', 'baseline');
  write('src', 'staged\n'); git('add', 'src'); write('src', 'unstaged\n'); git('mv', 'old', 'renamed');
  rmSync(join(root, 'gone')); write('bin', 'a\0b'); symlinkSync('src', join(root, 'link'));
  git('config', 'diff.external', 'touch marker'); git('config', 'core.fsmonitor', 'touch marker');
  const state = () => [readFileSync(join(root, '.git/index')), git('show-ref'), git('count-objects'), git('-c', 'core.fsmonitor=false', 'status', '--porcelain'), readFileSync(join(root, 'src'))];
  const before = state(); const list = await work();
  assert.deepEqual(list.rows.filter(r => r.file.path === 'src').map(r => r.group), ['unstaged', 'staged']);
  assert.equal(list.coverage, 'unsupported');
  assert.equal((await diff('staged', 'renamed')).file.from, 'old');
  assert.equal((await diff('unstaged', 'gone')).canOpenCurrent, false);
  assert.equal((await diff('untracked', 'bin')).patch.kind, 'binary');
  for (const group of ['staged', 'unstaged'] as const) {
    const { patch } = await diff(group, 'src'); assert.equal(patch.kind, 'text'); assert.equal(patch.hunks[0].lines.at(-1).text, group);
  }
  await assert.rejects(diff('untracked', 'link'), { code: 'STALE' });
  assert.deepEqual(state(), before);
});

test('历史使用固定 HEAD、根提交和合并第一父；分页拒绝漂移', native, async t => {
  const { root, api, git, write, page } = fixture(t);
  git('init', '-b', 'main'); write('root', 'first\n'); git('add', '.'); git('commit', '-qm', 'root');
  const sha = git('rev-parse', 'HEAD'); git('checkout', '-qb', 'side'); write('side', 'feature'); git('add', '.'); git('commit', '-qm', 'feature');
  git('checkout', '-q', 'main'); git('merge', '--no-ff', '-m', 'merge', 'side'); const head = git('rev-parse', 'HEAD');
  const history = await api.history(root, page, signal); assert.equal(history.next.kind, 'more');
  const commit = await api.commit(root, { root, head, sha: head }, signal); assert.deepEqual(commit.base, { kind: 'firstParent', sha });
  assert.equal(commit.files[0].path, 'side');
  assert.equal((await api.commit(root, { root, head, sha }, signal)).base.kind, 'emptyTree');
  write('root', 'dirty'); const diff = await api.diff(root, { root, head, source: 'commit', sha, path: 'root' }, signal);
  assert.equal(diff.patch.hunks[0].lines[0].text, 'first'); assert.equal(diff.canOpenCurrent, false);
  git('commit', '-qam', 'latest');
  await assert.rejects(api.history(root, { ...page, offset: 1, head }, signal), { code: 'STALE' });
});

test('HTTP 拒绝非本机、额外参数和重复路径', async t => {
  const { api, root } = fixture(t);
  const handler = createSessionGitRequestHandler(api);
  const server = createServer((req, res) => void handler(req, res, { kind: req.headers.local ? 'local' : 'remote', authenticated: true, loginKey: null }));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close());
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/api/sessions/${encodeURIComponent(root)}/git/work?root=${encodeURIComponent(root)}`;
  assert.equal((await fetch(url)).status, 403);
  for (const extra of ['&root=x', '&ref=main', '&from=x', '&path=../a']) assert.equal((await fetch(url + extra, { headers: { local: '1' } })).status, 400);
});

test('超限和非 UTF-8 仅影响所选补丁，历史工作树隔离', native, async t => {
  const { root, git, write, api, diff } = fixture(t);
  git('init', '-b', 'main'); write('huge', 'x'.repeat(1100000)); write('small', 'ok\n'); git('add', '.'); git('commit', '-qm', 'initial');
  const sha = git('rev-parse', 'HEAD');
  const large = await api.diff(root, { root, source: 'commit', head: sha, sha, path: 'huge' }, signal);
  assert.equal(large.patch.kind, 'tooLarge');
  writeFileSync(join(root, 'bad'), Buffer.from([0xff])); assert.equal((await diff('untracked', 'bad')).patch.kind, 'unsupportedEncoding');
  const linked = join(root, 'linked'); git('worktree', 'add', '-q', '-b', 'test', linked);
  writeFileSync(join(linked, 'small'), 'other worktree\n');
  const result = await api.diff(linked, { root: linked, source: 'commit', head: sha, sha, path: 'small' }, signal);
  assert.equal(result.patch.hunks[0].lines[0].text, 'ok');
});
