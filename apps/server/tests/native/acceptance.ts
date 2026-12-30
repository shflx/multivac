import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { FcmSecrets } from '../../src/storage/fcm-secrets.js';
import { mobileRoot } from '../../src/storage/mobile-epoch.js';
import { TaskGitService } from '../../src/application/task-git-service.js';
import { taskBranchName, taskDirectoryName } from '../../src/application/task-directory-names.js';
import { hostCapabilities } from '../../src/bootstrap/host-capabilities.js';
import { requireWorkspaceShell, sessionEnvironment, systemGit } from '../../src/host/commands.js';
import { gitEnvironment } from '../../src/host/git.js';
import { stopStdio, windowsStdio } from '../../src/host/processes.js';
import { MCP_STDIO_SUPERVISOR } from '../../src/runtime/executors/mcp-stdio-supervisor.js';
import { mcpWireFactory } from '../../src/runtime/executors/mcp-wire-factory.js';
import { mcpFixture } from '../fixtures/mcp-fixture.js';
import { NativeTaskTools } from '../../src/runtime/executors/native-task-tools.js';
import { nodeProcessSupervisors } from '../../src/runtime/executors/process-runtime.js';
import { TerminalProcess } from '../../src/runtime/executors/terminal-process.js';

const timeout = 60_000;
async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'Multivac 原生-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('本机验收必须具备完整服务能力；文件管理器由图形桌面验收', { timeout }, async () => {
  const host = await hostCapabilities();
  assert.notEqual(host.platform, 'other');
  assert.deepEqual(host.capabilities.filter(item => item.id !== 'fileManager' && !item.available), []);
});

test('本机配对密钥与设备推送资料可持久化，权限或链接异常时拒绝读取', { timeout }, async t => {
  const data = await fixture(t);
  const instance = '00112233445566778899aabb', id = randomUUID();
  const secrets = new FcmSecrets(data);
  assert.equal(secrets.read(id, 1), null);
  assert.throws(() => mobileRoot(data, instance, false));
  const root = mobileRoot(data, instance, true);
  assert.equal(root.length, 32);
  assert.deepEqual(mobileRoot(data, instance, false), root);
  secrets.write(id, 1, 'test-notification');
  assert.equal(new FcmSecrets(data).read(id, 1), 'test-notification');

  const key = join(data, 'private', 'mobile', `${instance}.key`);
  const token = join(data, 'private', 'fcm', 'tokens', `${id}.1`);
  if (process.platform !== 'win32') {
    await chmod(key, 0o644);
    await chmod(token, 0o640);
    assert.throws(() => mobileRoot(data, instance, false));
    assert.throws(() => secrets.read(id, 1));
    await chmod(key, 0o600);
    await chmod(token, 0o600);
  }
  await link(key, join(data, 'key-link'));
  await link(token, join(data, 'token-link'));
  assert.throws(() => mobileRoot(data, instance, true));
  assert.throws(() => secrets.read(id, 1));
});

test('真实 PTY 的 Unicode 参数、退出码与停止证明', { timeout }, async t => {
  const directory = await fixture(t);
  const terminal = new TerminalProcess(directory,
    { kind: 'custom', executable: '/bin/bash', argv: ['-c', 'printf "%s" "$1"; exit 7', 'bash', "终端 A'B"] },
    { cols: 90, rows: 24 });
  t.after(async () => { await terminal.stop(); terminal.dispose(); });
  const output: Buffer[] = [];
  terminal.onOutput = data => output.push(data);
  const exit = await new Promise<number>(resolve => { terminal.onExit = state => resolve(state.exitCode); });
  assert.equal(exit, 7);
  assert.match(Buffer.concat(output).toString(), /终端 A'B/);
  assert.equal(await terminal.stop(), true);
});

test('真实 PTY 调整尺寸后，新前台进程读到更新的行列数', { timeout }, async t => {
  const directory = await fixture(t);
  // 让新进程直接读取终端尺寸，避免把 Node 缓存的列数或 PTY 包装对象的属性当成系统回执。
  await writeFile(join(directory, 'size.cjs'), `
    const stage = process.argv[2];
    if (stage === 'before') {
      process.stdin.once('data', () => {
        process.stdin.pause();
        require('node:child_process').execFileSync(process.execPath, [__filename, 'after'], { stdio: 'inherit' });
      });
    }
    console.log(stage + '-' + process.stdout.getWindowSize().join('x'));
  `);
  const terminal = new TerminalProcess(directory,
    { kind: 'custom', executable: process.execPath, argv: ['size.cjs', 'before'] },
    { cols: 90, rows: 24 });
  t.after(async () => { await terminal.stop(); terminal.dispose(); });
  let output = '', resized = false;
  const exit = await new Promise<number>((resolve, reject) => {
    terminal.onExit = state => resolve(state.exitCode);
    terminal.onOutput = data => {
      output += data.toString();
      if (resized || !output.includes('before-')) return;
      resized = true;
      try {
        terminal.pty.resize(104, 30);
        terminal.pty.write('\r');
      } catch (error) { reject(error); }
    };
  });
  assert.equal(exit, 0, output);
  assert.match(output, /before-90x24/);
  assert.match(output, /after-104x30/);
  assert.equal(await terminal.stop(), true);
});

test('受监护 Bash 的日志、退出凭据和本次身份一致', { timeout }, async t => {
  const directory = await fixture(t);
  const log = join(directory, '日志.txt'), receipt = join(directory, '退出.json'), token = randomUUID();
  const child = nodeProcessSupervisors.bash();
  const done = once(child, 'close');
  child.stderr.resume();
  child.stdout.resume();
  child.stdin.on('error', () => {});
  child.stdin.write(JSON.stringify({ token, directory, log, receipt, env: sessionEnvironment(), program: requireWorkspaceShell(),
    graceMillis: 500, timeoutMillis: 15_000, maxBytes: 8192, command: "printf '工作区就绪'; exit 7" }) + '\n');
  t.after(() => { child.stdin.end(); });
  assert.deepEqual(await done, [0, null]);
  const proof = JSON.parse(await readFile(receipt, 'utf8'));
  assert.equal(proof.token, token);
  assert.equal(proof.treeStopped, true);
  assert.equal(proof.groupStopped, true);
  assert.equal(proof.code, 7);
  assert.equal(await readFile(log, 'utf8'), '工作区就绪');
});

test('MCP stdio 监护器保留参数和 UTF-8 字节边界，断开后回收本次实例', { timeout }, async t => {
  const cwd = await fixture(t);
  const argv = ['包含 空格', 'a"b', '&', '', '尾部\\'];
  const args = ['-e', "process.stdin.once('data', bytes => process.stdout.write(JSON.stringify([process.argv.slice(1), bytes.toString()])+'\\n'));", ...argv];
  const env = sessionEnvironment();
  const child = process.platform === 'win32' ? windowsStdio(process.execPath, args, cwd, env)
    : spawn(process.execPath, ['-e', MCP_STDIO_SUPERVISOR, JSON.stringify({ command: process.execPath, args, cwd, graceMillis: 500 })],
      { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null) stopStdio(child); });
  const done = once(child, 'close');
  child.stderr.resume();
  child.stdin.on('error', () => {});
  child.stdin.write('本机消息');
  let line = '';
  for await (const chunk of child.stdout) {
    line += chunk.toString();
    if (line.endsWith('\n')) { child.stdin.end(); break; }
  }
  assert.deepEqual(JSON.parse(line), [argv, '本机消息']);
  assert.deepEqual(await done, [0, null]);
});

if (process.platform === 'win32') test('Windows MCP 写入阻塞时并发关闭清空 Job，任务租约只结算一次', { timeout }, async t => {
  const cwd = await fixture(t);
  const f = mcpFixture();
  t.after(f.close);
  // 根进程不读取 stdin；即使取消失效，夹具也会自行退出，不让测试进程无限等待。
  const script = `
    const worker = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], {stdio:'ignore'});
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', method:'ready', params:[process.pid, worker.pid]})+'\\n');
    setTimeout(() => {}, 20000);
  `;
  const leases: string[] = [];
  const factory = mcpWireFactory({
    context: sessionId => ({ sessionId, host: 'task', taskId: 'task', runId: 'run', projectId: null, agentId: null,
      workingDirectory: cwd, accountId: f.account.accountId, transportAllowed: true }),
    transport: () => true, redactor: async () => value => value,
    lease: (_, phase, marker) => { if (phase !== 'progress') leases.push(`${phase}:${marker}`); return 4_000_000; },
  }, { credentials: async () => ({ environment: {}, headers: {} }), assertCurrent: () => {} }, [], f.repository);
  const wire = await factory.open({ ...f.service, transport: { kind: 'stdio', command: process.execPath, args: ['-e', script], cwd: null, environmentKeys: [] } },
    f.account, { sessionId: 'session', host: 'task' });
  const ready = Promise.withResolvers<unknown>();
  await wire.start(message => ready.resolve(message.params), () => ready.reject(new Error('服务未就绪')));
  const pids = await ready.promise;
  assert.ok(Array.isArray(pids) && pids.length === 2 && pids.every(pid => Number.isSafeInteger(pid) && pid > 0));
  let pending = true;
  const sent = wire.send({ jsonrpc: '2.0', method: 'fill', params: { data: 'a'.repeat(1_900_000) } })
    .then(() => { pending = false; }, () => { pending = false; });
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.ok(pending);
  const start = Date.now();
  await Promise.all([wire.close(), wire.close(), sent]);
  assert.ok(Date.now() - start < 10_000);
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.match(leases[0]!, /^starting:mcp-connection:/u);
  assert.deepEqual(leases, [leases[0], leases[0]!.replace(/^starting:/u, 'settled:')]);
});

if (process.platform === 'win32') test('Windows stdio 在服务就绪前取消，大块待写输入不阻止停止', { timeout }, async t => {
  const cwd = await fixture(t);
  const child = windowsStdio(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], cwd, sessionEnvironment());
  child.stdout.resume(); child.stderr.resume();
  const done = once(child, 'close');
  const start = Date.now();
  child.stdin.write(Buffer.alloc(2_000_000));
  stopStdio(child);
  assert.deepEqual(await done, [0, null]);
  assert.ok(Date.now() - start < 10_000);
});

if (process.platform === 'win32') test('Windows Job 关闭输入后，子进程读到 EOF 并返回完整数据', { timeout }, async t => {
  const cwd = await fixture(t);
  const payload = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  // 先等子进程就绪，再关闭写端。仅凭监护器的退出码无法区分自然退出和超时回收。
  const script = `
    const chunks = [];
    process.stdin.on('data', chunk => chunks.push(chunk));
    process.stdin.on('end', () => process.stdout.write(Buffer.concat(chunks).toString('hex')));
    process.stdout.write('ready\\n');
  `;
  const child = windowsStdio(process.execPath, ['-e', script], cwd, sessionEnvironment());
  t.after(() => { if (child.exitCode === null) stopStdio(child); });
  child.stderr.resume();
  const done = once(child, 'close');
  let output = '';
  for await (const chunk of child.stdout) {
    output += chunk.toString();
    if (!child.stdin.writableEnded && output.startsWith('ready\n')) child.stdin.end(payload);
  }
  assert.deepEqual(await done, [0, null]);
  assert.equal(output, 'ready\n' + payload.toString('hex'));
});

test('隔离脚本可落盘，不能打开受保护文件、派生进程或连接回环，输出超限时停止', { timeout }, async t => {
  const root = await fixture(t), cwd = join(root, '工作目录'), privateDir = join(root, '受保护');
  await mkdir(cwd);
  await mkdir(privateDir);
  const marker = join(privateDir, 'private.txt');
  await writeFile(marker, 'fixture');
  const server = createServer(socket => socket.destroy());
  t.after(() => { server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const tools = await NativeTaskTools.create(cwd, [privateDir]);
  t.after(() => tools.dispose());
  const result = await tools.execute(process.execPath, ['-e', `
    const fs = require('node:fs');
    if (fs.existsSync(${JSON.stringify(marker)})) process.exit(11);
    const child = require('node:child_process').spawnSync(process.execPath, ['-e','process.exit(0)']);
    if (!child.error) process.exit(12);
    const socket = require('node:net').connect(${port}, '127.0.0.1');
    socket.on('connect', () => process.exit(13));
    socket.on('error', () => fs.writeFileSync('确认.txt', '隔离正常'));
  `], { timeoutMs: 12_000 });
  assert.equal(result.code, 0, result.output.toString());
  assert.equal(await readFile(join(cwd, '确认.txt'), 'utf8'), '隔离正常');
  await assert.rejects(tools.execute(process.execPath, ['-e', "process.stdout.write('x'.repeat(8192))"], { limit: 64 }), /超过上限/);
});

test('真实 Git 工作树只提交指定中文文件，原分支与暂存区保持不变', { timeout }, async t => {
  const root = await fixture(t);
  const source = join(root, '项目'), workRoot = join(root, '工作根');
  const name = taskDirectoryName({ taskId: 'test', title: '原生验证' }, 'run');
  const directory = join(workRoot, 'tasks', name);
  await mkdir(source);
  await mkdir(join(workRoot, 'tasks'), { recursive: true });
  const program = systemGit();
  assert.ok(program);
  const git = (cwd: string, ...args: string[]) => execFileSync(program, args, {
    cwd, env: gitEnvironment(root), encoding: 'utf8', timeout: 12_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  git(source, 'init', '-b', 'main');
  git(source, 'config', 'user.name', 'Multivac test');
  git(source, 'config', 'user.email', 'fixture@localhost');
  git(source, 'commit', '--allow-empty', '-m', 'initial');
  const initial = git(source, 'rev-parse', 'HEAD');
  git(source, 'worktree', 'add', '-b', taskBranchName(name)!, directory, initial);
  await writeFile(join(directory, '笔记 01.md'), '原生测试');
  await writeFile(join(directory, 'other'), 'staged');
  git(directory, 'add', 'other');
  const service = new TaskGitService({ workRoot, source: () => ({ runId: 'run', directory, sourceDirectory: source }),
    lease: () => 1024 * 1024 });
  t.after(() => service.dispose());
  const signal = new AbortController().signal;
  await service.inspect('test', {}, signal);
  await service.commit('test', { paths: ['笔记 01.md'], message: 'test: 原生提交' }, signal);
  assert.equal(git(directory, 'show', 'HEAD:笔记 01.md'), '原生测试');
  assert.equal(git(directory, 'diff', '--cached', '--name-only'), 'other');
  assert.equal(git(source, 'rev-parse', 'HEAD'), initial);
});
