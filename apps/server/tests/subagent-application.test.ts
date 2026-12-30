import { markDeviceRequest as markRemoteRequest } from './fixtures/device-policy.js';
import { GLOBAL_ASSISTANT_SESSION_ID, COORDINATOR_PROJECT_PATH } from '@multivac/contracts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { resolve, join } from 'node:path';
import { createMultivacApplication } from '../src/bootstrap/application.js';
import { FakeCoordinatorAdapter } from '../src/runtime/executors/fake-coordinator-adapter.js';
import { testApplicationEnvironment } from './fixtures/test-environment.js';
import { createPiInternalToolSet } from '../src/runtime/executors/pi-internal-tools.js';
import { internalToolCommandId } from '../src/modules/internal-tools/internal-tool.js';

async function until(check: () => boolean | Promise<boolean>) {
  const end = Date.now() + 10000;
  while (!(await check())) { if (Date.now() > end) throw new Error('等待子智能体超时'); await new Promise(r => setTimeout(r, 20)); }
}
async function fixture(adapter?: FakeCoordinatorAdapter) {
  await mkdir('.tmp', { recursive: true }); const root = await mkdtemp(resolve('.tmp/subagent-app-'));
  const app = createMultivacApplication(testApplicationEnvironment(root), adapter ? { coordinatorAdapter: adapter } : {});
  await app.ready;
  await new Promise<void>(r => app.server.listen(0, '127.0.0.1', r));
  const address = app.server.address() as { port: number };
  const http = async (path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  await app.agents.update('general', { commandId: 'delegable', revision: 1, patch: { delegable: true, description: '适合独立检查，不适合需要授权的工作' } });
  assert.equal((await http('/api/sessions', { sessionId: 'parent', title: '父级' })).status, 201);
  const send = (text: string, commandId = 'send') => http('/api/sessions/parent/turns', { assistantSessionId: 'parent', commandId, text, contextRefs: [] });
  return { app, root, http, send, async close() { await new Promise<void>(r => app.server.close(() => r())); await app.close(); await rm(root, { recursive: true, force: true }); } };
}
const input = { agentId: 'general', mode: 'read', goal: '独立检查', context: '资料', deliverable: '给出结论', reason: '并行分析' };
const script = (args: typeof input & { writeScope?: string[] } = input, call = 'delegate') => `内部工具：delegate_to_subagent#${call} ${JSON.stringify(args)}`;

test('实际父工具同批并行五个，第六个拒绝，结论有界且子会话不进入列表', async () => {
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const adapter = new FakeCoordinatorAdapter({ seedsHistory: () => false, promptScenarioResolver: text => text.startsWith('目标：') ? 'success' : 'internalTools' });
  const original = adapter.prompt.bind(adapter);
  adapter.prompt = async (id, text, ...args) => { if (text.startsWith('目标：')) await gate; return original(id, text, ...args); };
  const f = await fixture(adapter);
  try {
    const pending = f.send(Array.from({ length: 6 }, (_, i) => script(input, `call-${i}`)).join('\n'));
    await until(() => f.app.subagents.repository.page('parent', 0, 20).total === 5);
    const running = f.app.subagents.repository.page('parent', 0, 20).items;
    assert.equal(running.filter(r => r.run.status === 'running').length, 5);
    release(); assert.equal((await pending).status, 200);
    await until(() => !f.app.subagents.occupies('parent'));
    const records = f.app.subagents.repository.page('parent', 0, 20).items;
    assert.ok(records.every(r => r.run.status === 'succeeded'), JSON.stringify(records.map(r => ({ status: r.run.status, summary: r.run.summary }))));
    assert.ok(records.every(r => r.run.outputBytes > 0 && r.run.executor));
    const history = await f.http('/api/sessions/parent/session');
    assert.match(JSON.stringify(history.body), /最多并发 5/);
    const sessions = JSON.stringify((await f.http('/api/sessions')).body);
    assert.ok(records.every(r => !sessions.includes(r.run.sessionId)));
    assert.ok(records.every(r => r.run.summary.length <= 8000));
  } finally { release(); await f.close(); }
});

for (const parent of ['parent', GLOBAL_ASSISTANT_SESSION_ID]) {
  test(`${parent}：实际 execute 子级使用共用 bash 真实写入，取消父级确认子级和进程停止`, async () => {
    const f = await fixture();
    try {
      const command = "printf 'child' > child.txt && node -e \"setTimeout(()=>process.exit(1),60000)\"";
      const global = parent === GLOBAL_ASSISTANT_SESSION_ID;
      const turns = global ? '/api/assistant/turns' : '/api/sessions/parent/turns';
      const projectId = global ? (await f.http('/api/projects', { name: '委派取消' })).body.project.projectId : undefined;
      const args = { ...input, projectId, mode: 'execute', writeScope: ['child.txt'], context: `bash执行：${JSON.stringify({ command, mode: 'foreground' })}` };
      const pending = f.http(turns, { assistantSessionId: parent, commandId: 'send', text: script(args), contextRefs: [] });
      let cancel: Awaited<ReturnType<typeof f.http>>;
      try {
        // 进程已启动时，shell 还可能没有执行到重定向写入。
        await until(async () => {
          if (!f.app.managedProcesses.list(true).some(p => p.state === 'running')) return false;
          const record = f.app.subagents.repository.page(parent, 0, 20).items[0]!;
          try {
            return await readFile(join(record.workingDirectory.path, 'child.txt'), 'utf8') === 'child';
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
            throw error;
          }
        });
      } finally {
        // 即使读取断言失败，也要结束前台命令，让挂起的 HTTP 请求能够收尾。
        cancel = await f.http(`${turns}/current/cancel`, { assistantSessionId: parent, commandId: 'cancel' });
      }
      const sent = await pending;
      const record = f.app.subagents.repository.page(parent, 0, 20).items[0]!;
      assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
      assert.equal(cancel.body.status, 'terminal');
      assert.equal(cancel.body.terminalOutcome, 'accepted');
      assert.equal(sent.body.terminalOutcome, 'cancelled');
      await until(() => !f.app.subagents.occupies(parent));
      assert.ok(f.app.managedProcesses.list(true).every(p => ['exited', 'failed'].includes(p.state)));
      const child = f.app.subagents.get(record.run.id);
      assert.equal(child.status, 'cancelled');
      assert.equal(child.stopConfirmed, true);
    } finally { await f.close(); }
  });
}

test('实际委派入口逐层返回摘要，第二层没有委派、MCP、Skill、人工或成果工具', async () => {
  const adapter = new FakeCoordinatorAdapter({ seedsHistory: () => false, promptScenarioResolver: () => 'internalTools' });
  const f = await fixture(adapter);
  try {
    const nested = script({ ...input, context: '内部工具：request_task_input {"question":"越权"}' }, 'nested');
    await f.send(script({ ...input, context: nested }));
    const first = f.app.subagents.repository.page('parent', 0, 20).items[0]!.run;
    const second = f.app.subagents.repository.byCall(first.sessionId, 'nested')?.run;
    assert.ok(second, first.summary);
    assert.equal(first.depth, 1);
    assert.equal(second.depth, 2);
    assert.equal(second.rootSessionId, 'parent');
    assert.equal(second.parentCommandId, `subagent-send:${first.id}`);
    assert.equal(second.status, 'succeeded', second.summary);
    assert.match(second.summary, /request_task_input/);
    assert.ok(first.summary.includes(second.summary));
    assert.ok(JSON.stringify((await f.http('/api/sessions/parent/session')).body).includes(second.id));
    assert.equal((await f.http('/api/subagents?rootSessionId=parent')).body.total, 2);
    assert.equal((await f.http('/api/subagents?parentSessionId=parent')).body.total, 1);
    assert.equal((await f.http(`/api/subagents?parentSessionId=${first.sessionId}`)).body.items[0].id, second.id);
    for (const run of [first, second]) {
      const creation = adapter.calls.find(c => c.method === 'createSession' && c.input.assistantSessionId === run.sessionId);
      assert.ok(creation && creation.method === 'createSession');
      const tools = creation.input.internalTools!;
      const specs = tools.specs.map(s => s.name);
      assert.equal(specs.includes('delegate_to_subagent'), run.depth === 1);
      assert.equal(tools.validate('delegate_to_subagent', { ...input, projectId: 'forbidden' }).ok, false);
      for (const forbidden of ['request_task_input', 'submit_task_result', 'call_mcp_tool', 'skill_load']) assert.ok(!specs.includes(forbidden));
    }
    await assert.rejects(f.app.subagents.delegate(second.sessionId, 'third', { ...input, mode: 'read' }, new AbortController().signal), /最多两层/);
  } finally { await f.close(); }
});

for (const host of ['工作会话', '任务']) test(`${host}委派单次请求超过剩余额度时父子均不扣费`, async () => {
  let release!: () => void, waiting = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const adapter = new FakeCoordinatorAdapter({ seedsHistory: () => false, promptScenarioResolver: text => text.includes('内部工具：') ? 'internalTools' : 'success' });
  const prompt = adapter.prompt.bind(adapter);
  adapter.prompt = async (id, text, ...args) => {
    if (text.startsWith('目标：独立检查')) { waiting = true; await gate; }
    return prompt(id, text, ...args);
  };
  const f = await fixture(adapter);
  const { subagents, tasks, taskExecution } = f.app;
  const db = new DatabaseSync(f.app.paths.databasePath);
  let pending: Promise<unknown> | undefined;
  try {
    let parent = 'parent';
    if (host === '任务') {
      const task = tasks.create({ commandId: 'create', title: '检查', goal: script() }).task;
      await taskExecution.control(task.taskId, { commandId: 'start', revision: task.revision, action: 'start' });
      parent = tasks.detail(task.taskId).runs![0]!.sessionId;
      pending = taskExecution.idle();
    } else pending = f.send(script());
    await until(() => waiting);
    const record = subagents.repository.page(parent, 0, 1).items[0]!;
    const child = record.run;
    if (child.taskId) {
      const bytes = taskExecution.budget(child.taskId).remainingBytes - 1024;
      taskExecution.nativeLease(parent, 'starting', 'other', bytes);
      taskExecution.nativeLease(parent, 'settled', 'other', 0);
    } else db.exec('UPDATE subagent_parent_budget SET max_bytes = output_bytes + 1024');
    const remaining = () => subagents.lease(child.sessionId, 'check', 'next', 0);
    assert.equal(remaining(), 1024);
    assert.throws(() => subagents.lease(child.sessionId, 'starting', 'tool', 1025), /单次请求超过剩余额度.*请求 1025 字节.*剩余 1024 字节/);
    assert.equal(remaining(), 1024);
    assert.equal(subagents.get(child.id).outputBytes, child.outputBytes);
    assert.equal(subagents.get(child.id).status, 'running');

    child.maxOutputBytes = child.outputBytes + 512;
    subagents.repository.save(record);
    assert.throws(() => subagents.lease(child.sessionId, 'starting', 'tool', 513), /单次请求超过剩余额度.*剩余 512 字节/);
    assert.equal(remaining(), 512);
    assert.equal(subagents.lease(child.sessionId, 'starting', 'tool', 512), 0);
    assert.equal(subagents.get(child.id).outputBytes, child.outputBytes + 512);
  } finally { release(); await pending; db.close(); await f.close(); }
});

test('任务 Run 实际委派多个只读子级，输出归入父任务额度', async () => {
  const f = await fixture();
  try {
    const task = f.app.tasks.create({ commandId: 'task-create', title: '并行检查', goal: [script(input, 'task-a'), script(input, 'task-b')].join('\n') }).task;
    await f.app.taskExecution.control(task.taskId, { commandId: 'task-start', revision: task.revision, action: 'start' });
    await f.app.taskExecution.idle();
    const detail = f.app.tasks.detail(task.taskId);
    const run = detail.runs![0]!;
    const children = f.app.subagents.repository.page(run.sessionId, 0, 20).items;
    assert.equal(children.length, 2);
    assert.ok(children.every(r => r.run.taskRunId === run.runId && r.run.taskId === task.taskId && r.run.status === 'succeeded'), JSON.stringify(children.map(r => r.run)));
    const db = new DatabaseSync(f.app.paths.databasePath);
    try { assert.equal(db.prepare('SELECT COUNT(*) AS n FROM subagent_parent_budget').get()?.n, 0); }
    finally { db.close(); }
    assert.ok(run.outputBytes! >= children.reduce((n, r) => n + r.run.outputBytes, 0));
  } finally { await f.close(); }
});

test('只读过程接口返回完整工具输入输出、分页及真实身份，不提供发送入口', async () => {
  const f = await fixture();
  try {
    await f.send(script({ ...input, mode: 'execute', writeScope: ['output.txt'], context: 'bash执行：' + JSON.stringify({ command: "printf '独立完整输出'", timeout: 5 }) } as any));
    const record = f.app.subagents.repository.page('parent', 0, 20).items[0]!;
    assert.equal(record.run.status, 'succeeded');
    const listing = await f.http('/api/subagents?parentSessionId=parent');
    assert.equal(listing.status, 200); assert.equal(listing.body.items[0].parentTitle, '父级');
    assert.ok(listing.body.items[0].toolCalls > 0);
    const endpoint = `/api/subagents/${record.run.id}/process`;
    const page = await f.http(endpoint + '?limit=2');
    assert.equal(page.body.available, true); assert.equal(page.body.items.length, 2); assert.equal(page.body.nextOffset, 2);
    const full = await f.http(endpoint + '?limit=100');
    assert.ok(full.body.items.some((entry: any) => entry.role === 'tool' && entry.phase === 'input' && entry.text.includes('printf')));
    assert.ok(full.body.items.some((entry: any) => entry.role === 'tool' && entry.phase === 'output' && entry.text.includes('独立完整输出')));
    assert.equal((await f.http(endpoint, {})).status, 405);
    assert.equal((await f.http(`/api/sessions/${record.run.sessionId}/turns`, { commandId: 'bad', assistantSessionId: record.run.sessionId, text: '重新运行', contextRefs: [] })).status, 404);
  } finally { await f.close(); }
});

test('实际子级运行时经 Pi 提交通道使用专用 SQLite 账本，真实运行检查后保存提交 SHA', { skip: process.platform === 'win32' }, async () => {
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const adapter = new FakeCoordinatorAdapter({ seedsHistory: () => false,
    promptScenarioResolver: text => text.startsWith('目标：') ? 'success' : 'internalTools' });
  const original = adapter.prompt.bind(adapter);
  adapter.prompt = async (id, text, ...args) => { if (text.startsWith('目标：')) await gate; return original(id, text, ...args); };
  const f = await fixture(adapter);
  let pending: ReturnType<typeof f.send> | undefined;
  try {
    pending = f.send(script({ ...input, mode: 'execute', writeScope: ['code.txt'] } as any));
    await until(() => f.app.subagents.repository.page('parent', 0, 20).items.some(r => r.run.status === 'running'));
    const child = f.app.subagents.repository.page('parent', 0, 20).items[0]!;
    const creation = adapter.calls.find(c => c.method === 'createSession' && c.input.assistantSessionId === child.run.sessionId);
    assert.ok(creation && creation.method === 'createSession');
    const directory = child.workingDirectory.path, exec = promisify(execFile);
    const git = async (...args: string[]) => (await exec('/usr/bin/git', ['-C', directory, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', ...args],
      { env: { PATH: '/usr/bin:/bin', HOME: directory, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } })).stdout.trim();
    await git('init', '-b', 'test-runtime');
    await git('config', '--local', 'user.name', 'Test'); await git('config', '--local', 'user.email', 'test@localhost');
    await writeFile(join(directory, 'code.txt'), 'before'); await git('add', 'code.txt'); await git('commit', '-m', 'baseline');
    await writeFile(join(directory, 'code.txt'), 'after');
    const sessionId = child.run.sessionId;
    const check = () => { f.app.subagents.lease(sessionId, 'check', 'runtime-check', 0); };
    const checked = await f.app.managedProcesses.bash.execute({ sessionId, executionId: `subagent-send:${child.run.id}`, directory }, 'runtime-check',
      { command: "node -e \"if(require('fs').readFileSync('code.txt','utf8')!=='after')process.exit(1)\"", mode: 'foreground' },
      new AbortController().signal, () => {}, undefined, check, {
        check,
        start: (marker, bytes) => ({ maxBytes: f.app.subagents.lease(sessionId, 'starting', marker, bytes), maxMillis: 10000 }),
        progress: (marker, bytes) => f.app.subagents.lease(sessionId, 'progress', marker, bytes),
        settle: marker => { f.app.subagents.lease(sessionId, 'settled', marker, 0); },
      });
    assert.equal(checked.exitCode, 0);
    await until(() => f.app.managedProcesses.list(true).some(p => p.sessionId === sessionId && p.state === 'exited' && p.exitCode === 0));
    const tools = createPiInternalToolSet(sessionId, creation.input.internalTools!);
    const inspect = tools.definitions.find(tool => tool.name === 'inspect_subagent_git')!;
    const commit = tools.definitions.find(tool => tool.name === 'commit_subagent_code')!;
    const abort = new AbortController().signal;
    await inspect.execute('inspect', { paths: ['code.txt'] }, abort, undefined, {} as never);
    const args = { paths: ['code.txt'], message: 'fix: 保存子级改动' };
    const result = await commit.execute('commit', args, abort, undefined, {} as never);
    assert.deepEqual(await commit.execute('commit', args, abort, undefined, {} as never), result);
    const hash = await git('rev-parse', 'HEAD');
    assert.match(JSON.stringify(result), new RegExp(hash));
    assert.equal(await git('rev-list', '--count', 'HEAD'), '2');
    assert.deepEqual(f.app.subagents.get(child.run.id).commitHashes, [hash]);
    const db = new DatabaseSync(f.app.paths.databasePath);
    try {
      const command = internalToolCommandId(sessionId, 'commit');
      const row = db.prepare('SELECT session_id, status, outcome_json FROM subagent_tool_call WHERE command_id=?').get(command) as { session_id: string; status: string; outcome_json: string };
      assert.equal(row.session_id, sessionId); assert.equal(row.status, 'succeeded'); assert.match(row.outcome_json, new RegExp(hash));
      assert.equal(db.prepare('SELECT 1 FROM internal_tool_call WHERE command_id=?').get(command), undefined);
      assert.equal(db.prepare('SELECT 1 FROM assistant_session_registry WHERE session_id=?').get(sessionId), undefined);
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    } finally { db.close(); }
    assert.ok(!JSON.stringify((await f.http('/api/sessions')).body).includes(sessionId));
    release(); assert.equal((await pending).status, 200);
    await until(() => !f.app.subagents.occupies('parent'));
  } finally { release(); await pending; await f.close(); }
});

test('工作会话受理时固定额度；中途修改、重放不重置，下一轮与全局采用新值', async () => {
  const adapter = new FakeCoordinatorAdapter({ seedsHistory: () => false });
  const f = await fixture(adapter);
  const db = new DatabaseSync(f.app.paths.databasePath);
  const row = (id: string) => db.prepare('SELECT * FROM subagent_parent_budget WHERE command_id=?').get(id);
  try {
    adapter.armPromptCompletionBarrier();
    const pending = f.send('第一轮');
    await adapter.waitForPromptCompletionBarrierEntry();
    const first = row('send');
    assert.equal(first?.max_millis, 21_600_000);
    assert.equal(first?.max_bytes, 16_777_216);
    assert.equal(first?.output_bytes, 0);
    const address = f.app.server.address();
    assert.ok(address && typeof address !== 'string');
    const patch = await fetch(`http://127.0.0.1:${address.port}/api/preferences`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workTurnMillis: 1_800_000, workTurnOutputBytes: 4_194_304 }),
    });
    assert.equal(patch.status, 200);
    adapter.releasePromptCompletionBarrier();
    assert.equal((await pending).body.terminalOutcome, 'succeeded');
    const after = row('send');
    assert.ok(Number(after?.output_bytes) > 0);
    assert.deepEqual({ ...after }, { ...first, output_bytes: after?.output_bytes });
    await f.send('第一轮');
    assert.deepEqual(row('send'), after);
    await f.send('第二轮', 'second');
    assert.equal(row('second')?.max_millis, 1_800_000);
    assert.equal(row('second')?.max_bytes, 4_194_304);
    const global = await f.http('/api/assistant/turns', { assistantSessionId: 'global-coordinator', commandId: 'global', text: '全局', contextRefs: [] });
    assert.equal(global.body.terminalOutcome, 'succeeded');
    assert.equal(row('global')?.max_millis, 1_800_000);
    assert.ok(Number(row('global')?.output_bytes) > 0);
  } finally { adapter.releasePromptCompletionBarrier(); db.close(); await f.close(); }
});

test('无输出到期中止主会话，旧定时器不能停止下一轮', async t => {
  const adapter = new FakeCoordinatorAdapter({ seedsHistory: () => false });
  const f = await fixture(adapter);
  const db = new DatabaseSync(f.app.paths.databasePath);
  try {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    await f.send('首轮');
    t.mock.timers.tick(1000);
    adapter.armPromptCompletionBarrier();
    const pending = f.send('静默运行', 'silent');
    await adapter.waitForPromptCompletionBarrierEntry();
    t.mock.timers.tick(21_599_000);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(adapter.isStreaming('parent'), { ok: true, value: true });
    t.mock.timers.tick(1000);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(adapter.isStreaming('parent'), { ok: true, value: false });
    adapter.releasePromptCompletionBarrier();
    const result = (await pending).body;
    assert.equal(result.terminalOutcome, 'failed');
    assert.equal(result.error.code, 'WORK_TURN_TIME_LIMIT');
    assert.match(result.error.message, /^本轮时长额度已用尽.*6 小时.*已停止.*新消息.*偏好/);
    assert.equal(db.prepare("SELECT output_bytes FROM subagent_parent_budget WHERE command_id='silent'").get()?.output_bytes, 0);
  } finally { t.mock.timers.reset(); adapter.releasePromptCompletionBarrier(); db.close(); await f.close(); }
});

test('正文增量用尽已登记的输出额度，停止原因随回执和历史保留', async () => {
  const adapter = new FakeCoordinatorAdapter({ seedsHistory: () => false });
  const f = await fixture(adapter);
  const db = new DatabaseSync(f.app.paths.databasePath);
  try {
    db.prepare('INSERT INTO subagent_parent_budget VALUES (?, ?, ?, ?, ?, ?)').run('send', 'parent', new Date().toISOString(), 1_800_000, 4_194_304, 4_194_303);
    adapter.armPromptCompletionBarrier(true, { responseText: '测试正文' });
    const pending = f.send('输出');
    await adapter.waitForPromptCompletionBarrierEntry();
    await until(() => adapter.taskToolsStopped('parent'));
    adapter.releasePromptCompletionBarrier();
    const result = (await pending).body;
    assert.equal(result.terminalOutcome, 'failed');
    assert.equal(result.error.code, 'WORK_TURN_OUTPUT_LIMIT');
    assert.match(result.error.message, /^本轮输出额度已用尽.*4 MB.*已停止.*新消息.*偏好/);
    assert.deepEqual((await f.send('输出')).body, result);
    assert.match(JSON.stringify((await f.http('/api/sessions/parent/session')).body), /WORK_TURN_OUTPUT_LIMIT/);
    assert.equal((await f.send('继续', 'next')).body.terminalOutcome, 'succeeded');
  } finally { adapter.releasePromptCompletionBarrier(); db.close(); await f.close(); }
});

test('子级消耗共享输出额度后，父级停止且子级与真实进程一并收尾', async () => {
  const f = await fixture();
  const db = new DatabaseSync(f.app.paths.databasePath);
  try {
    const context = `bash执行：${JSON.stringify({ command: 'node -e "setInterval(()=>{},1000)"', mode: 'foreground' })}`;
    const pending = f.send(script({ ...input, mode: 'execute', writeScope: ['result.txt'], context }));
    await until(() => f.app.managedProcesses.list(true).some(p => p.state === 'running'));
    const child = f.app.subagents.repository.page('parent', 0, 1).items[0]!.run;
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM subagent_parent_budget').get()?.n, 1);
    db.exec('UPDATE subagent_parent_budget SET output_bytes = max_bytes - 1');
    assert.throws(() => f.app.subagents.lease(child.sessionId, 'progress', 'model-output', 1), /父级输出额度已用完/);
    const result = (await pending).body;
    assert.equal(result.error.code, 'WORK_TURN_OUTPUT_LIMIT');
    assert.match(result.error.message, /16 MB/);
    await until(() => !f.app.subagents.occupies('parent'));
    assert.ok(f.app.subagents.get(child.id).stopConfirmed);
    assert.ok(f.app.managedProcesses.list(true).every(p => ['exited', 'failed'].includes(p.state)));
  } finally { db.close(); await f.close(); }
});

test('全局委派按本轮点名或关联选项目，远程、缺省项目、越界及失效配置不启动', async () => {
  const f = await fixture();
  const id = GLOBAL_ASSISTANT_SESSION_ID;
  const page = () => f.app.subagents.repository.page(id, 0, 10);
  const send = async (commandId: string, args: Record<string, unknown>) => {
    const text = `内部工具：delegate_to_subagent#${commandId} ${JSON.stringify({ ...input, agentId: undefined, ...args })}`;
    const response = await f.http('/api/assistant/turns', { assistantSessionId: id, commandId, text, contextRefs: [] });
    assert.equal(response.body.terminalOutcome, 'succeeded', JSON.stringify(response));
    return JSON.stringify((await f.http('/api/assistant/session')).body);
  };
  try {
    const a = (await f.http('/api/projects', { name: '甲' })).body.project;
    const b = (await f.http('/api/projects', { name: '乙' })).body.project;
    const before = (await f.http('/api/sessions')).body;
    assert.match(await send('missing', {}), /先确认目标项目/);
    const address = f.app.server.address();
    assert.ok(address && typeof address !== 'string');
    const link = await fetch(`http://127.0.0.1:${address.port}${COORDINATOR_PROJECT_PATH}`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: 'link', projectId: a.projectId, revision: 0 }),
    });
    assert.equal(link.status, 200);
    f.app.server.prependOnceListener('request', markRemoteRequest);
    assert.match(await send('remote', {}), /仅限本机/);
    assert.match(await send('outside', { mode: 'write', writeScope: [b.directories[0].path] }), /writeScope 超出/);
    assert.match(await send('invalid-agent', { agentId: 'coordinator' }), /不可委派|不存在/);
    assert.equal(page().total, 0);
    const preferred = (await f.app.agents.create({ commandId: 'preferred', name: '项目审查', description: '独立审查' })).agent;
    assert.match(await send('unknown', { agentId: 'MissingAgent' }), /可用：.*general（/);
    assert.match(await send('disabled-id', { agentId: preferred.agentId }), /未开启委派/);
    const patch = await fetch(`http://127.0.0.1:${address.port}/api/preferences`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ defaultTaskAgentId: preferred.agentId }),
    });
    assert.equal(patch.status, 200);
    assert.match(await send('disabled-default', {}), /不可委派/);
    assert.equal(page().total, 0);
    await f.app.agents.update(preferred.agentId, { commandId: 'enable', revision: preferred.revision, patch: { delegable: true } });
    await send('default', {});
    await send('nullable', { agentId: null });
    assert.deepEqual(page().items.map(item => item.run.agent.agentId), [preferred.agentId, preferred.agentId]);
    const reviewer = (await f.app.agents.create({ commandId: 'reviewer', name: 'Reviewer', description: '审查', delegable: true })).agent;
    await send('explicit', { projectId: b.projectId, agentId: 'reviewer', mode: 'execute', writeScope: ['probe'],
      context: `bash执行：${JSON.stringify({ command: 'printf ok > probe', mode: 'foreground' })}` });
    assert.equal(await readFile(join(b.directories[0].path, 'probe'), 'utf8'), 'ok');
    assert.equal(page().total, 3);
    for (const project of [a, b]) {
      const record = page().items.find(item => item.run.targetProject?.projectId === project.projectId);
      assert.equal(record?.workingDirectory.path, project.directories[0].path);
      assert.equal(record?.run.status, 'succeeded', record?.run.summary);
      assert.equal(record.run.agent.agentId, project === a ? preferred.agentId : reviewer.agentId);
    }
    assert.equal((await f.http(COORDINATOR_PROJECT_PATH)).body.project.projectId, a.projectId);
    assert.deepEqual((await f.http('/api/sessions')).body, before);
    await rm(a.directories[0].path, { recursive: true });
    assert.match(await send('unavailable', { projectId: null, agentId: null }), /主目录不可用/);
    assert.equal(page().total, 3);
  } finally { await f.close(); }
});

for (const host of ['工作会话', '任务']) test(`${host}：第二层输出逐级记账，根只扣一次，结束清除两层租约`, async () => {
  const adapter = new FakeCoordinatorAdapter({ seedsHistory: () => false,
    promptScenarioResolver: text => text.includes('内部工具：') ? 'internalTools' : 'success' });
  const gate = Promise.withResolvers<void>();
  const prompt = adapter.prompt.bind(adapter);
  let waiting = false;
  adapter.prompt = async (id, text, ...args) => {
    if (text.startsWith('目标：末层')) { waiting = true; await gate.promise; }
    return prompt(id, text, ...args);
  };
  const f = await fixture(adapter);
  const { subagents, tasks, taskExecution } = f.app;
  const db = new DatabaseSync(f.app.paths.databasePath);
  let pending: Promise<unknown> | undefined;
  try {
    const goal = script({ ...input, context: script({ ...input, goal: '末层' }, 'nested') });
    const task = host === '任务' ? tasks.create({ commandId: 'create', title: '两层检查', goal }).task : null;
    if (task) {
      await taskExecution.control(task.taskId, { commandId: 'start', revision: task.revision, action: 'start' });
      pending = taskExecution.idle();
    } else pending = f.send(goal);
    await until(() => waiting);
    const run = () => task && tasks.detail(task.taskId).runs![0]!;
    const first = subagents.repository.byCall(run()?.sessionId ?? 'parent', 'delegate')!.run;
    const second = subagents.repository.byCall(first.sessionId, 'nested')!.run;
    if (task) assert.deepEqual(run()?.nativePendingIds, [`subagent:${first.id}`, `subagent:${second.id}`]);
    const rootBytes = () => run()?.outputBytes ?? Number(db.prepare('SELECT output_bytes FROM subagent_parent_budget').get()?.output_bytes);
    const before = rootBytes();
    const upper = subagents.repository.get(first.id)!;
    upper.run.maxOutputBytes = first.outputBytes + 4096;
    subagents.repository.save(upper);
    assert.throws(() => subagents.lease(second.sessionId, 'starting', 'request', 4097), /超过剩余额度/);
    assert.equal(subagents.lease(second.sessionId, 'progress', 'output', 64), 4032);
    assert.equal(subagents.get(second.id).outputBytes, second.outputBytes + 64);
    assert.equal(subagents.get(first.id).outputBytes, first.outputBytes + 64);
    assert.equal(rootBytes(), before + 64);
    const leaf = subagents.repository.get(second.id)!;
    leaf.run.maxOutputBytes = leaf.run.outputBytes + 1;
    subagents.repository.save(leaf);
    assert.throws(() => subagents.lease(second.sessionId, 'progress', 'output', 1), /子级输出额度已用完/);
    await until(() => subagents.get(second.id).status === 'stopping');
    gate.resolve(); await pending;
    assert.equal(subagents.get(second.id).status, 'exhausted');
    assert.equal(subagents.get(first.id).status, 'succeeded');
    assert.equal(subagents.occupies(first.sessionId), false);
    if (task) assert.deepEqual(run()?.nativePendingIds, []);
  } finally { gate.resolve(); await pending; db.close(); await f.close(); }
});

test('全局两层使用同一冻结项目，拒绝提升方式或越过真实写入范围', async () => {
  const f = await fixture();
  try {
    const project = (await f.http('/api/projects', { name: '两层委派' })).body.project;
    const nested = { ...input, mode: 'write', writeScope: ['allowed/file'] };
    const context = [script(nested, 'ok'), script({ ...nested, mode: 'execute' }, 'upgrade'),
      script({ ...nested, writeScope: ['allowed/../other'] }, 'outside')].join('\n');
    const args = { ...input, projectId: project.projectId, mode: 'write', writeScope: ['allowed'], context };
    await f.http('/api/assistant/turns', { assistantSessionId: GLOBAL_ASSISTANT_SESSION_ID, commandId: 'global', text: script(args), contextRefs: [] });
    const first = f.app.subagents.repository.byCall(GLOBAL_ASSISTANT_SESSION_ID, 'delegate')!;
    const children = f.app.subagents.repository.page(first.run.sessionId, 0, 5);
    assert.equal(children.total, 1, first.run.summary);
    const second = children.items[0]!;
    assert.equal(second.run.status, 'succeeded', second.run.summary);
    assert.deepEqual(second.run.targetProject, first.run.targetProject);
    assert.deepEqual(second.workingDirectory, first.workingDirectory);
    assert.match(first.run.summary, /方式不得超过上级/);
    assert.match(first.run.summary, /writeScope 超出上级/);
  } finally { await f.close(); }
});
