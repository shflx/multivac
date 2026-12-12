import assert from 'node:assert/strict';
import { lstat, mkdtemp, rm, writeFile, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { createMultivacApplication } from '../src/bootstrap/application.js';
import { FakeCoordinatorAdapter } from '../src/runtime/executors/fake-coordinator-adapter.js';
import { testApplicationEnvironment } from './fixtures/test-environment.js';
import { TaskWorkingDirectories } from '../src/application/task-working-directories.js';
import { TaskExecutionService } from '../src/application/task-execution-service.js';
import { TaskService } from '../src/application/task-service.js';
import { AssistantEventStream } from '../src/application/assistant-event-stream.js';
import { SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';

test('准备阶段取消等待真实准备收尾，不创建或发送会话', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-task-prepare-'));
  const store = new SqliteAssistantStore(join(root, 'db.sqlite'));
  const tasks = new TaskService({ afterCommit: () => {}, facts: store.taskFacts, requireProject: () => {} });
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  let created = false;
  const execution = new TaskExecutionService({ settleArtifacts: async () => {},
    tasks, runs: store.taskRuns, events: new AssistantEventStream(),
    prepare: async () => { entered(); await new Promise<void>((resolve) => { release = resolve; }); return { directory: { kind: 'task-isolated', path: root }, baseline: null }; },
    createSession: async () => { created = true; }, runtime: () => { throw new Error('尚无会话'); },
  });
  try {
    const task = tasks.create({ commandId: 'c', title: '准备取消', goal: '核对' }).task;
    await execution.control(task.taskId, { commandId: 'start', revision: 1, action: 'start' });
    await ready;
    const stop = execution.control(task.taskId, { commandId: 'cancel', revision: tasks.get(task.taskId).revision, action: 'cancel' });
    assert.equal(store.taskRuns.active().length, 1);
    release(); await stop;
    assert.equal(created, false);
    assert.equal(tasks.get(task.taskId).status, 'cancelled');
    assert.equal(store.taskRuns.active().length, 0);
  } finally { execution.dispose(); store.close(); await rm(root, { recursive: true, force: true }); }
});

test('任务通过现有命令服务启动、暂停、继续与取消，单轮结束不等于长期目标完成', { skip: process.platform !== 'darwin' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-task-exec-'));
  const adapter = new FakeCoordinatorAdapter();
  const app = createMultivacApplication({ ...testApplicationEnvironment(root), MULTIVAC_COORDINATOR_ADAPTER: 'fake' }, { coordinatorAdapter: adapter });
  try {
    await app.ready;
    let task = app.tasks.create({ commandId: 'create', title: '核对', goal: '在独立目录整理报告' }).task;
    adapter.armPromptCompletionBarrier();
    const command = { commandId: 'start', revision: task.revision, action: 'start' as const };
    const started = await app.taskExecution.control(task.taskId, command);
    await adapter.waitForPromptCompletionBarrierEntry();
    task = app.tasks.get(task.taskId);
    assert.equal(task.status, 'running');
    assert.equal(app.tasks.detail(task.taskId).runs?.length, 1);
    assert.deepEqual(await app.taskExecution.control(task.taskId, command), started);
    assert.equal(app.tasks.detail(task.taskId).runs?.length, 1);
    const firstRun = app.tasks.detail(task.taskId).runs![0]!;
    assert.ok(firstRun.directory?.path.includes('/tasks/'));
    const created = adapter.calls.find((call) => call.method === 'createSession' && call.input.assistantSessionId === firstRun.sessionId);
    assert.ok(created?.method === 'createSession');
    const tools = created.input.internalTools!;
    assert.deepEqual(tools.specs.map((spec) => spec.name).sort(), ['call_mcp_tool', 'commit_task_code', 'complete_task', 'confirm_human_task', 'get_task', 'get_task_execution_tree', 'inspect_task_git', 'list_managed_processes', 'list_mcp_tools', 'list_task_attachments', 'list_task_groups', 'list_tasks', 'propose_git_publish', 'read_git', 'read_managed_process_log', 'read_project_resource', 'read_task_attachment', 'report_task_child', 'request_task_input', 'start_managed_process', 'stop_managed_process', 'stop_session_processes', 'submit_task_result', 'update_task', 'web_fetch', 'web_search']);
    await writeFile(join(firstRun.directory!.path, 'service.cjs'), 'setInterval(()=>console.log("真实工具启动"),100);');
    const processResult = await tools.invoke({ assistantSessionId: firstRun.sessionId, toolName: 'start_managed_process', toolCallId: 'start-service', args: { name: '任务依赖', script: 'service.cjs', port: null, requiredWhileRunning: true } }, new AbortController().signal);
    assert.equal(processResult.ok, true);
    assert.equal(app.managedProcesses.list().length, 1);
    assert.equal(app.managedProcesses.list()[0]!.state, 'running');
    const query = await tools.invoke({ assistantSessionId: firstRun.sessionId, toolName: 'get_task', toolCallId: 'read-current', args: { taskId: task.taskId } }, new AbortController().signal);
    assert.equal(query.ok, true);
    const changed = await tools.invoke({ assistantSessionId: firstRun.sessionId, toolName: 'update_task', toolCallId: 'change-running-goal', args: { taskId: task.taskId, revision: task.revision, patch: { goal: '替换执行范围' } } }, new AbortController().signal);
    assert.equal(changed.ok, false);
    if (!changed.ok) assert.match(changed.reason, /先安全停止/);
    assert.equal(app.tasks.get(task.taskId).goal, '在独立目录整理报告');
    assert.throws(() => app.tasks.update(task.taskId, { commandId: 'human-during-run', revision: task.revision, patch: { humanOnly: true } }), /安全停止/);
    const pause = app.taskExecution.control(task.taskId, { commandId: 'pause', revision: task.revision, action: 'pause' });
    adapter.releasePromptCompletionBarrier();
    await pause;
    task = app.tasks.get(task.taskId);
    assert.equal(task.status, 'paused');
    assert.equal(app.managedProcesses.list()[0]!.state, 'exited');
    assert.throws(() => app.tasks.update(task.taskId, { commandId: 'human-after-run', revision: task.revision, patch: { humanOnly: true } }), /已有执行记录/);
    assert.equal(app.tasks.detail(task.taskId).runs![0]!.stopConfirmed, true);
    await app.taskExecution.control(task.taskId, { commandId: 'resume', revision: task.revision, action: 'resume' });
    await app.taskExecution.idle();
    task = app.tasks.get(task.taskId);
    assert.equal(task.status, 'waiting');
    assert.equal(task.completedAt, null);
    assert.equal(app.tasks.detail(task.taskId).runs![0]!.status, 'settled');
    assert.equal(task.sessionId, firstRun.sessionId);
    await app.taskExecution.control(task.taskId, { commandId: 'cancel', revision: task.revision, action: 'cancel' });
    assert.equal(app.tasks.get(task.taskId).status, 'cancelled');
    await assert.rejects(app.taskExecution.control(task.taskId, { commandId: 'again', revision: app.tasks.get(task.taskId).revision, action: 'start' }), /终态/);
  } finally { adapter.releasePromptCompletionBarrier(); await app.taskExecution.idle(); app.close(); await rm(root, { recursive: true, force: true }); }
});

test('停止不能确认时保留租约，迟到成功不能覆盖取消意图', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-task-stop-'));
  const store = new SqliteAssistantStore(join(root, 'db.sqlite'));
  const tasks = new TaskService({ afterCommit: () => {}, facts: store.taskFacts, requireProject: () => {} });
  let release!: (receipt: any) => void;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const execution = new TaskExecutionService({ settleArtifacts: async () => {},
    tasks, runs: store.taskRuns, events: new AssistantEventStream(), stopTimeoutMs: 10,
    prepare: async () => ({ directory: { kind: 'task-isolated', path: root }, baseline: null }), createSession: async () => {},
    runtime: () => ({ commands: {
      currentPromptCommandId: () => 'active',
      send: async () => { entered(); return new Promise((resolve) => { release = resolve; }); },
      cancel: async () => { throw new Error('无法确认停止'); },
    } }),
  });
  try {
    const task = tasks.create({ commandId: 'create', title: '停止验证', goal: '核对' }).task;
    await execution.control(task.taskId, { commandId: 'start', revision: task.revision, action: 'start' });
    await ready;
    await execution.control(task.taskId, { commandId: 'cancel', revision: tasks.get(task.taskId).revision, action: 'cancel' });
    assert.equal(tasks.get(task.taskId).status, 'recovery');
    assert.equal(store.taskRuns.active().length, 1);
    await assert.rejects(execution.control(task.taskId, { commandId: 'resume', revision: tasks.get(task.taskId).revision, action: 'resume' }), /取消意图/);
    release({ terminalOutcome: 'succeeded', runtimeSessionId: 'pi-session', runtimeEntryId: 'entry' });
    await execution.idle();
    assert.equal(tasks.get(task.taskId).status, 'cancelled');
    assert.equal(tasks.get(task.taskId).completedAt, null);
    assert.equal(store.taskRuns.active().length, 0);
  } finally { execution.dispose(); store.close(); await rm(root, { recursive: true, force: true }); }
});

test('Git 任务从固定 HEAD 创建独占 worktree，保留 dirty 用户工作树', { skip: process.platform !== 'darwin' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-task-git-'));
  const source = join(root, 'source');
  const work = join(root, 'work');
  await mkdir(source); await mkdir(work);
  const git = async (args: string[]) => (await promisify(execFile)('git', ['-C', source, ...args])).stdout.trim();
  try {
    await git(['init']);
    await git(['config', 'user.name', '任务测试']); await git(['config', 'user.email', 'test@example.com']);
    await writeFile(join(source, 'example.txt'), 'baseline'); await git(['add', '.']); await git(['commit', '-m', 'baseline']);
    const baseline = await git(['rev-parse', 'HEAD']);
    await writeFile(join(source, 'example.txt'), 'user-dirty');
    const directories = new TaskWorkingDirectories(work, () => ({ projectId: 'p', name: '项目', directories: [{ kind: 'mounted', path: source }], defaultConstraints: '', createdAt: '' }));
    const result = await directories.prepare({ taskId: 'task', projectId: 'p', title: '修复任务日志展示' } as any, 'run', new AbortController().signal);
    assert.equal(result.baseline, baseline);
    assert.equal(result.directory.kind, 'worktree');
    assert.match(result.directory.path, /\/tasks\/修复任务日志展示-[a-f0-9]{20}$/u);
    const branch = (await promisify(execFile)('git', ['-C', result.directory.path, 'branch', '--show-current'])).stdout.trim();
    assert.match(branch, /^multivac-task-修复任务日志展示-[a-f0-9]{20}$/u);
    assert.equal(await readFile(join(result.directory.path, 'example.txt'), 'utf8'), 'baseline');
    assert.equal(await readFile(join(source, 'example.txt'), 'utf8'), 'user-dirty');
    assert.ok((await git(['status', '--porcelain'])).includes('example.txt'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('依赖进程未证明退出时保留 Run 租约，即使模型已返回', async () => {
  const store = new SqliteAssistantStore(':memory:');
  const tasks = new TaskService({ afterCommit: () => {}, facts: store.taskFacts, requireProject: () => {} });
  let checked = false;
  const execution = new TaskExecutionService({ settleArtifacts: async () => {}, tasks, runs: store.taskRuns, events: new AssistantEventStream(),
    prepare: async () => ({ directory: { kind: 'task-isolated', path: '/test-only' }, baseline: null }),
    createSession: async () => {}, runtime: () => ({ commands: {
      currentPromptCommandId: () => null,
      send: async () => { throw new Error('模型已结束'); }, cancel: async () => { throw new Error('没有执行'); },
    } }),
    stopRequiredProcesses: async () => { checked = true; return false; },
  });
  try {
    const task = tasks.create({ commandId: 'create', title: '依赖进程', goal: '核对' }).task;
    await execution.control(task.taskId, { commandId: 'start', revision: task.revision, action: 'start' });
    await execution.idle();
    assert.equal(checked, true);
    assert.equal(tasks.get(task.taskId).status, 'recovery');
    assert.equal(store.taskRuns.active().length, 1);
  } finally { execution.dispose(); store.close(); }
});

test('暂停停止未确认时，迟到派发事件不得改回运行中', async () => {
  const store = new SqliteAssistantStore(':memory:');
  const tasks = new TaskService({ afterCommit: () => {}, facts: store.taskFacts, requireProject: () => {} });
  const events = new AssistantEventStream();
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const execution = new TaskExecutionService({ settleArtifacts: async () => {}, tasks, runs: store.taskRuns, events, stopTimeoutMs: 5,
    prepare: async () => ({ directory: { kind: 'task-isolated', path: '/test-only' }, baseline: null }), createSession: async () => {},
    runtime: () => ({ commands: { currentPromptCommandId: () => 'active', cancel: async () => { throw new Error('未知'); },
      send: async () => { entered(); await new Promise<void>((resolve) => { release = resolve; }); throw new Error('已结束'); },
    } }),
  });
  try {
    const task = tasks.create({ commandId: 'create', title: '暂停竞争', goal: '核对' }).task;
    await execution.control(task.taskId, { commandId: 'start', revision: task.revision, action: 'start' }); await ready;
    await execution.control(task.taskId, { commandId: 'pause', revision: tasks.get(task.taskId).revision, action: 'pause' });
    const run = store.taskRuns.active()[0]!;
    const before = tasks.get(task.taskId);
    events.publish({ type: 'assistant.command.handed_to_pi', cursor: '100', assistantSessionId: run.sessionId, commandId: run.commandId,
      occurredAt: new Date().toISOString(), data: { dispatchMode: 'prompt' } } as any);
    assert.equal(tasks.get(task.taskId).status, before.status);
    assert.equal(tasks.get(task.taskId).pauseSource, 'user');
    assert.equal(store.taskRuns.get(run.runId)!.stopConfirmed, false);
    release(); await execution.idle();
    assert.equal(tasks.get(task.taskId).status, 'paused');
  } finally { execution.dispose(); store.close(); }
});

test('继续任务复用原 worktree，移除后说明原因且不重建', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-resume-'));
  const app = createMultivacApplication(testApplicationEnvironment(root), { coordinatorAdapter: new FakeCoordinatorAdapter() });
  try {
    await app.ready;
    const source = join(root, 'repo');
    await mkdir(source);
    const git = (...args: string[]) => promisify(execFile)('git', ['-C', source, ...args]);
    await git('init');
    await git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'base');
    await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const address = app.server.address();
    assert.ok(address && typeof address !== 'string');
    const response = await fetch(`http://127.0.0.1:${address.port}/api/projects`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: '测试', directory: source }),
    });
    assert.equal(response.status, 201);
    const { project: { projectId } } = await response.json();
    const { taskId } = app.tasks.create({ commandId: 'create', projectId, title: '核对', goal: '整理报告' }).task;
    const run = async (action: 'start' | 'resume') => {
      const { revision } = app.tasks.get(taskId);
      await app.taskExecution.control(taskId, { action, revision, commandId: `${action}-${revision}` });
      await app.taskExecution.idle();
      return app.tasks.get(taskId);
    };
    const first = await run('start');
    assert.equal(first.status, 'waiting', first.reason);
    const directory = app.tasks.detail(taskId).runs![0]!.directory;
    assert.ok(directory?.kind === 'worktree');
    const resumed = await run('resume');
    assert.equal(resumed.status, 'waiting', resumed.reason);
    assert.equal(resumed.sessionId, first.sessionId);
    await git('worktree', 'remove', directory.path);
    const failed = await run('resume');
    assert.match(failed.reason, /worktree.*不存在.*恢复.*新建任务/);
    assert.equal(failed.status, 'failed');
    assert.equal(app.tasks.detail(taskId).runs![0]!.reason, failed.reason);
    assert.ok(failed.reason.includes(directory.path));
    await assert.rejects(lstat(directory.path), { code: 'ENOENT' });
  } finally {
    app.server.close();
    await app.taskExecution.idle();
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
