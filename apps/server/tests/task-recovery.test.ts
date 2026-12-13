import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMultivacApplication } from '../src/bootstrap/application.js';
import { FakeCoordinatorAdapter } from '../src/runtime/executors/fake-coordinator-adapter.js';
import { testApplicationEnvironment } from './fixtures/test-environment.js';
import type { Task, TaskRun } from '@multivac/contracts';
import { AssistantEventStream } from '../src/application/assistant-event-stream.js';
import { HumanRequestService } from '../src/application/human-request-service.js';
import { TaskExecutionService } from '../src/application/task-execution-service.js';
import { TaskScheduler } from '../src/application/task-scheduler.js';
import { TaskService } from '../src/application/task-service.js';
import { WorkbenchEvents } from '../src/application/workbench-events.js';
import { SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';

function fixture(database = ':memory:', onSend?: () => Promise<void>) {
  const store = new SqliteAssistantStore(database);
  const events = new WorkbenchEvents();
  const assistantEvents = new AssistantEventStream();
  // 人工请求服务在下方按需重建；任务提交后的协作在调用时才引用当前实例。
  const tasks = new TaskService({ afterCommit: (task) => { requests?.afterTaskCommit(task); scheduler?.wake(); }, facts: store.taskFacts, events, requireProject: () => {} });
  let sends = 0;
  let processesStopped = true;
  const execution = new TaskExecutionService({ settleArtifacts: async () => {}, tasks, requests: store.humanRequests, runs: store.taskRuns, events: assistantEvents,
    ...(onSend ? { stopTimeoutMs: 50 } : {}),
    prepare: async task => {
      if (onSend) return { directory: { kind: 'task-isolated', path: `/test-only/${task.taskId}` }, baseline: null };
      throw new Error('恢复必须保留原目录');
    },
    createSession: async () => {}, requiredProcessesStopped: () => processesStopped,
    runtime: () => ({ commands: {
      currentPromptCommandId: () => null, cancel: async () => { throw new Error('旧服务已经退出'); },
      send: async (command) => {
        sends++;
        if (onSend) {
          assistantEvents.publish({ cursor: '1', eventId: 'started', assistantSessionId: command.assistantSessionId, commandId: command.commandId,
            type: 'assistant.command.handed_to_pi', data: { kind: 'send', dispatchMode: 'prompt' }, occurredAt: new Date().toISOString() });
          await onSend();
        }
        return { ...command, kind: 'send', status: 'terminal', terminalOutcome: 'succeeded', error: null,
          runtimeSessionId: 'pi', runtimeEntryId: 'checkpoint', runtimeTurnRef: null, createdAt: '', updatedAt: '' };
      },
    } }),
  });
  let scheduler: TaskScheduler | undefined;
  let requests: HumanRequestService | undefined;
  const startRequests = () => {
    requests?.dispose();
    requests = new HumanRequestService({ tasks, runs: store.taskRuns, requests: store.humanRequests, execution, events, assistantEvents,
      authorization: { list: () => [], decide: () => { throw new Error('测试不涉及授权'); } },
      reviewArtifact: () => { throw new Error('测试不涉及成果审核'); },
    });
    requests.recover();
    return requests;
  };
  return { store, tasks, execution, events, startRequests, sends: () => sends,
    setProcessesStopped(value: boolean) { processesStopped = value; },
    recover() { scheduler = new TaskScheduler(tasks, execution, store.taskRuns, store.taskRuntime).start(); },
    reconcile() { scheduler!.reconcileProcessExits(); },
    seed(id: string, status: Task['status'] = 'running', stopConfirmed = false, nativePendingIds: string[] = []) {
      const task = tasks.create({ commandId: `create:${id}`, title: id, goal: '核对已有成果' }).task;
      const run: TaskRun = { runId: `run:${id}`, taskId: task.taskId, sessionId: `session:${id}`, commandId: `command:${id}`,
        status: 'recovery', stopIntent: null, stopConfirmed, ownerId: 'old-service', ownerPid: 99999999,
        hasStarted: true, nativeLeaseFenced: true, nativePendingIds, pendingToolIds: [], toolFailures: 0,
        directory: { kind: 'task-isolated', path: `/test-only/${id}` }, baseline: null, projectId: null, goal: task.goal, scope: '',
        runtimeSessionId: 'pi', runtimeEntryId: 'checkpoint', reason: '旧执行等待恢复', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      store.taskRuns.save(run);
      tasks.transition(task.taskId, { commandId: `seed:${id}`, key: id, kind: 'fixture', summary: '模拟旧服务的持久化运行' },
        current => ({ ...current, status, pauseSource: 'environment', currentRunId: run.runId, sessionId: run.sessionId }));
      return { task: tasks.get(task.taskId), run };
    },
    async close() { await execution.idle(); requests?.dispose(); scheduler?.dispose(); execution.dispose(); store.close(); },
  };
}

test('启动先确认旧执行停止，再补建恢复请求；用户决定后复用原目录和会话', async () => {
  const f = fixture();
  try {
    const { task, run } = f.seed('restart');
    f.recover();
    assert.equal(f.tasks.get(task.taskId).status, 'recovery');
    assert.equal(f.store.taskRuns.get(run.runId)?.stopConfirmed, true);
    assert.equal(f.store.taskRuns.active().length, 0);
    const requests = f.startRequests();
    const pending = requests.list(task.taskId);
    assert.equal(pending.length, 1);
    const request = pending[0]!;
    assert.equal(request.kind, 'recovery');
    assert.equal(request.runId, run.runId);
    assert.equal(request.status, 'pending');
    assert.equal(request.recovery?.canResume, true);
    assert.equal(f.sends(), 0);
    await assert.rejects(f.execution.control(task.taskId, { commandId: 'bypass-request', revision: f.tasks.get(task.taskId).revision, action: 'resume' }), /原人工请求/);
    const input = { commandId: 'confirm-continue', revision: request.revision, decision: 'continue' as const };
    await requests.decide(request.requestId, input);
    await f.execution.idle();
    assert.equal(f.sends(), 1);
    const next = f.store.taskRuns.get(f.tasks.get(task.taskId).currentRunId!)!;
    assert.notEqual(next.runId, run.runId);
    assert.equal(next.sessionId, run.sessionId);
    assert.deepEqual(next.directory, run.directory);
    await requests.decide(request.requestId, input);
    assert.equal(f.store.taskRuns.list(task.taskId).length, 2);
  } finally { await f.close(); }
});

test('补齐已有等待恢复任务时遍历全部分页，重复初始化保留已有请求及草稿', async () => {
  const f = fixture();
  try {
    const legacy = f.seed('legacy', 'recovery', true);
    const now = new Date().toISOString();
    f.store.humanRequests.save({ requestId: 'legacy-request', taskId: legacy.task.taskId, runId: legacy.run.runId,
      sessionId: legacy.run.sessionId, kind: 'recovery', revision: 3, status: 'pending', question: '旧版本恢复问题',
      artifactVersionId: null, authorizationRequestId: null, decision: null, answer: '保留的输入', reason: '', createdAt: now, updatedAt: now });
    for (let i = 0; i < 101; i++) f.seed(`history-${i}`, 'recovery', true);
    f.recover();
    let requests = f.startRequests();
    const before = requests.list();
    assert.equal(before.length, 102);
    assert.ok(before.every(request => request.kind === 'recovery' && request.status === 'pending'));
    assert.equal(requests.get('legacy-request').revision, 3);
    assert.equal(requests.get('legacy-request').answer, '保留的输入');
    requests = f.startRequests();
    assert.deepEqual(requests.list(), before);
    assert.equal(f.sends(), 0);
  } finally { await f.close(); }
});

for (const blocker of ['native-tool', 'process'] as const) test(`恢复请求不绕过停止证明：${blocker}`, async () => {
  const f = fixture();
  try {
    const { task, run } = f.seed(blocker, 'running', false, blocker === 'native-tool' ? ['unconfirmed-tool'] : []);
    f.setProcessesStopped(blocker !== 'process');
    f.recover();
    const requests = f.startRequests();
    const request = requests.list(task.taskId)[0]!;
    assert.equal(request.status, 'pending');
    assert.equal(request.recovery?.canResume, false);
    await assert.rejects(requests.decide(request.requestId, { commandId: 'unsafe-continue', revision: request.revision, decision: 'continue' }), /停止尚不能确认/);
    await assert.rejects(f.execution.control(task.taskId, { commandId: 'unsafe-resume', revision: f.tasks.get(task.taskId).revision, action: 'resume' }), /原人工请求|未确认停止/);
    assert.equal(f.store.taskRuns.get(run.runId)?.stopConfirmed, false);
    assert.equal(f.store.taskRuns.list(task.taskId).length, 1);
    assert.equal(f.sends(), 0);
  } finally { await f.close(); }
});

test('保持停止的决定跨请求服务重建保留，退出证明补齐后允许用户显式继续', async () => {
  const f = fixture();
  try {
    const { task, run } = f.seed('late-proof');
    f.setProcessesStopped(false);
    f.recover();
    let requests = f.startRequests();
    const request = requests.list(task.taskId)[0]!;
    const decision = { commandId: 'stay-stopped', revision: request.revision, decision: 'stop' as const };
    const answered = await requests.decide(request.requestId, decision);
    assert.equal(requests.pending(task.taskId), false);
    assert.equal(f.tasks.get(task.taskId).status, 'recovery');
    requests = f.startRequests();
    assert.equal(requests.pending(task.taskId), false);
    assert.equal(requests.get(request.requestId).status, 'answered');
    f.setProcessesStopped(true);
    f.reconcile();
    assert.equal(f.store.taskRuns.get(run.runId)?.stopConfirmed, true);
    assert.equal(f.tasks.get(task.taskId).status, 'recovery');
    assert.equal(requests.pending(task.taskId), false);
    assert.equal(f.sends(), 0);
    assert.deepEqual(await requests.decide(request.requestId, decision), { ...answered, stopConfirmed: true, recovery: requests.get(request.requestId).recovery });
    await f.execution.control(task.taskId, { commandId: 'explicit-continue', revision: f.tasks.get(task.taskId).revision, action: 'resume' });
    await f.execution.idle();
    assert.equal(f.sends(), 1);
    assert.equal(f.store.taskRuns.list(task.taskId).length, 2);
  } finally { await f.close(); }
});

test('没有待处理请求且旧执行已停止的 recovery 任务接受显式继续，命令重放不重复执行', async () => {
  const f = fixture();
  try {
    const { task, run } = f.seed('explicit-resume', 'recovery', true);
    await assert.rejects(f.execution.control(task.taskId, { commandId: 'wrong-start', revision: task.revision, action: 'start' }), /继续|恢复/);
    const input = { commandId: 'resume', revision: task.revision, action: 'resume' as const };
    const receipt = await f.execution.control(task.taskId, input);
    await f.execution.idle();
    assert.equal(f.sends(), 1);
    assert.deepEqual(await f.execution.control(task.taskId, input), receipt);
    assert.equal(f.store.taskRuns.list(task.taskId).length, 2);
    assert.equal(f.tasks.get(task.taskId).sessionId, run.sessionId);
  } finally { await f.close(); }
});

for (const blocker of ['missing-run', 'unconfirmed-stop', 'pending-tool', 'cancelled-run'] as const) test(`显式继续 recovery 仍核对原执行：${blocker}`, async () => {
  const f = fixture();
  try {
    const { task, run } = f.seed(blocker, 'recovery', blocker !== 'unconfirmed-stop');
    if (blocker === 'pending-tool') f.store.taskRuns.save({ ...run, pendingToolIds: ['unconfirmed-tool'] });
    if (blocker === 'cancelled-run') f.store.taskRuns.save({ ...run, stopIntent: 'cancel' });
    if (blocker === 'missing-run') f.tasks.transition(task.taskId, { commandId: 'missing-run', key: blocker, kind: 'fixture', summary: '缺失原执行' }, current => ({ ...current, currentRunId: null }));
    await assert.rejects(f.execution.control(task.taskId, { commandId: 'blocked-resume', revision: f.tasks.get(task.taskId).revision, action: 'resume' }), /原执行|未确认停止|工具副作用|取消意图/);
    assert.equal(f.store.taskRuns.list(task.taskId).length, 1);
    assert.equal(f.sends(), 0);
  } finally { await f.close(); }
});


for (const canResume of [false, true]) test(`真实应用重启补齐 Inbox 恢复请求并保留原决定，停止已确认=${canResume}`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-restart-recovery-'));
  const environment = testApplicationEnvironment(root);
  let adapter = new FakeCoordinatorAdapter();
  let app = createMultivacApplication(environment, { coordinatorAdapter: adapter });
  try {
    await app.ready;
    const task = app.tasks.create({ commandId: 'restart-task', title: '重启恢复核对', goal: '保留原工作目录与检查点' }).task;
    const databasePath = app.paths.databasePath;
    await app.close();
    const store = new SqliteAssistantStore(databasePath);
    try {
      const tasks = new TaskService({ afterCommit: () => {}, facts: store.taskFacts, requireProject: () => {} });
      const at = new Date().toISOString();
      const run: TaskRun = { runId: 'restart-run', taskId: task.taskId, sessionId: 'restart-session', commandId: 'old-command',
        status: 'running', stopIntent: null, stopConfirmed: false, ownerId: 'old-service', ownerPid: 99999999,
        hasStarted: true, nativeLeaseFenced: true, nativePendingIds: canResume ? ['subagent:interrupted', 'subagent:released'] : ['unconfirmed-tool'], pendingToolIds: [], toolFailures: 0,
        directory: { kind: 'task-isolated', path: join(root, 'work', 'old-task') }, baseline: null,
        projectId: null, goal: task.goal, scope: '', runtimeSessionId: 'old-pi', runtimeEntryId: 'old-checkpoint',
        reason: '旧服务执行中', createdAt: at, updatedAt: at };
      if (canResume) for (const id of ['interrupted', 'released']) {
        store.subagents.save({ context: '', fingerprint: id, workingDirectory: run.directory!, execution: null, runtimeConfig: null,
          markers: { 'event:old-tool': true }, run: {
            id, sessionId: `session-${id}`, parentSessionId: run.sessionId, parentCommandId: run.commandId, parentToolCallId: id,
            taskId: task.taskId, taskRunId: run.runId, agent: store.agents.list()[0]!, executor: null, mode: 'execute',
            goal: '核对', deliverable: '报告', reason: '', writeScope: [], status: 'interrupted', summary: '', summaryTruncated: false,
            outputBytes: 0, elapsedMs: 0, toolCalls: 1, totalTokens: null, currentStep: null, changedFiles: [], commitHashes: [],
            maxMillis: 1000, maxOutputBytes: 1024, stopConfirmed: id === 'released', createdAt: at, startedAt: at, endedAt: at,
          } });
      }
      store.taskRuns.save(run);
      tasks.transition(task.taskId, { commandId: 'seed-old-run', key: task.taskId, kind: 'fixture', summary: '模拟进程重启前的持久化事实' },
        current => ({ ...current, status: 'running', currentRunId: run.runId, sessionId: run.sessionId }));
    } finally { store.close(); }
    adapter = new FakeCoordinatorAdapter();
    app = createMultivacApplication(environment, { coordinatorAdapter: adapter });
    await app.ready;
    assert.equal(app.tasks.get(task.taskId).status, 'recovery');
    const request = app.humanRequests.list(task.taskId)[0]!;
    assert.equal(request.kind, 'recovery');
    assert.equal(request.runId, 'restart-run');
    assert.equal(request.recovery?.canResume, canResume);
    assert.equal(request.recovery?.checkpoint, 'old-checkpoint');
    assert.equal(app.inbox.get(request.requestId).human?.requestId, request.requestId);
    assert.equal(adapter.calls.some(call => call.method === 'prompt'), false);
    await app.close();
    app = createMultivacApplication(environment, { coordinatorAdapter: new FakeCoordinatorAdapter() });
    await app.ready;
    assert.deepEqual(app.humanRequests.list(task.taskId), [request]);
    assert.equal(app.tasks.detail(task.taskId).runs?.length, 1);
    if (!canResume) {
      await app.humanRequests.decide(request.requestId, { commandId: 'keep-stopped', revision: request.revision, decision: 'stop' });
      assert.equal(app.humanRequests.pending(task.taskId), false);
      await app.close();
      app = createMultivacApplication(environment, { coordinatorAdapter: new FakeCoordinatorAdapter() });
      await app.ready;
      assert.equal(app.tasks.get(task.taskId).status, 'recovery');
      assert.equal(app.humanRequests.pending(task.taskId), false);
      assert.equal(app.humanRequests.list(task.taskId).length, 1);
      await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
      const address = app.server.address();
      assert.ok(address && typeof address !== 'string');
      const url = `http://127.0.0.1:${address.port}/api/tasks/${task.taskId}`;
      const detail = await (await fetch(url)).json();
      const send = (revision: number) => fetch(`${url}/force-cancel`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ commandId: 'force-recovery', revision, scope: detail.forceCancelScope }) });
      assert.equal((await send(detail.task.revision - 1)).status, 409);
      const response = await send(detail.task.revision);
      assert.equal(response.status, 200);
      const cancelled = (await response.json()).task;
      assert.equal(cancelled.status, 'cancelled');
      app.server.close();
      await app.close();
      app = createMultivacApplication(environment, { coordinatorAdapter: new FakeCoordinatorAdapter() });
      await app.ready;
      assert.deepEqual(app.tasks.get(task.taskId), cancelled);
      assert.equal(app.tasks.detail(task.taskId).runs![0]!.stopConfirmed, false);
      app.tasks.remove(task.taskId, { commandId: 'delete-recovery', revision: cancelled.revision });
      await app.close();
      app = createMultivacApplication(environment, { coordinatorAdapter: new FakeCoordinatorAdapter() });
      await app.ready;
      assert.throws(() => app.tasks.get(task.taskId), /已删除/);
      assert.equal(app.humanRequests.get(request.requestId).decision, 'stop');
    }
  } finally { await app.close(); await rm(root, { recursive: true, force: true }); }
});

for (const late of [false, true]) test(`旧运行补齐停止证明后结算已保存的取消与未结束工具：${late ? '迟到凭据' : '启动时'}`, async () => {
  const f = fixture();
  try {
    const { task, run } = f.seed('saved-cancel');
    f.store.taskRuns.save({ ...run, stopIntent: 'cancel', pendingToolIds: ['ordinary'] });
    f.setProcessesStopped(!late);
    f.recover();
    if (late) {
      assert.equal(f.tasks.get(task.taskId).status, 'recovery');
      f.setProcessesStopped(true);
      f.reconcile();
    }
    const stopped = f.store.taskRuns.get(run.runId)!;
    assert.equal(stopped.status, 'cancelled');
    assert.equal(stopped.stopConfirmed, true);
    assert.deepEqual(stopped.pendingToolIds, []);
    assert.equal(stopped.toolFailures, 1);
    const cancelled = f.tasks.get(task.taskId);
    assert.equal(cancelled.status, 'cancelled');
    f.tasks.remove(task.taskId, { commandId: 'remove', revision: cancelled.revision });
  } finally { await f.close(); }
});

test('子运行跨实例补证仅清除对应父运行的标记', async () => {
  const f = fixture();
  try {
    const { task, run } = f.seed('child-proof', 'recovery', false, ['subagent:child']);
    f.store.taskRuns.save({ ...run, stopIntent: 'cancel' });
    f.recover();
    const child = { id: 'child', taskId: task.taskId, taskRunId: run.runId, parentSessionId: run.sessionId, parentCommandId: run.commandId, stopConfirmed: true };
    f.execution.reconcileSubagentLease({ ...child, stopConfirmed: false });
    f.execution.reconcileSubagentLease({ ...child, parentCommandId: 'other' });
    f.reconcile();
    assert.deepEqual(f.store.taskRuns.get(run.runId)?.nativePendingIds, ['subagent:child']);
    f.execution.reconcileSubagentLease(child);
    f.reconcile();
    assert.equal(f.tasks.get(task.taskId).status, 'cancelled');
    assert.equal(f.store.taskRuns.get(run.runId)?.stopConfirmed, true);
  } finally { await f.close(); }
});

test('停止未核实：强制取消幂等、保留审计与租约，外发对账后才允许软删除', async () => {
  const f = fixture();
  try {
    const { task, run } = f.seed('force', 'running', false, ['subagent:child']);
    f.store.taskRuns.save({ ...run, pendingToolIds: ['ordinary'] });
    f.recover();
    const requests = f.startRequests();
    const detail = f.tasks.detail(task.taskId);
    const input = { commandId: 'force', revision: detail.task.revision, scope: detail.forceCancelScope! };
    const publish = { id: 'publish', sessionId: run.sessionId, taskId: task.taskId, revision: 1, status: 'unknown' as const,
      repository: '/repo', remote: 'origin', target: 'origin/main', ref: 'main', commit: 'abc', summary: '发布', account: '', createdAt: run.createdAt, updatedAt: run.createdAt, result: '' };
    f.tasks.facts(facts => facts.externalOperations.saveOperation(publish));
    await assert.rejects(f.execution.forceCancel(task.taskId, { ...input, revision: 1 }), { code: 'TASK_CONFLICT' });
    const [first, replay] = await Promise.all([f.execution.forceCancel(task.taskId, input), f.execution.forceCancel(task.taskId, input)]);
    assert.deepEqual(replay, first);
    const cancelled = first.task;
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(requests.list(task.taskId)[0]?.status, 'invalidated');
    assert.ok(Date.parse(cancelled.forceCancellation!.at));
    assert.deepEqual(cancelled.forceCancellation, { at: cancelled.forceCancellation!.at, runId: run.runId, nativePendingIds: ['subagent:child'], pendingToolIds: ['ordinary'], requiredProcessIds: [] });
    assert.equal(f.store.taskRuns.get(run.runId)?.stopConfirmed, false);
    await assert.rejects(f.execution.control(task.taskId, { commandId: 'resume', action: 'resume', revision: cancelled.revision }));
    const remove = { commandId: 'delete', revision: cancelled.revision };
    assert.throws(() => f.tasks.remove(task.taskId, remove), /外发操作对账/);
    assert.deepEqual(f.tasks.facts(facts => facts.externalOperations.operation(publish.id)), publish);
    f.tasks.facts(facts => facts.externalOperations.saveOperation({ ...publish, status: 'succeeded', revision: 2 }));
    f.tasks.remove(task.taskId, remove);
    const conflict = { ...run, runId: 'other', sessionId: 'other' };
    assert.throws(() => f.store.taskRuns.save(conflict), /task_run_directory_lease/);
    assert.throws(() => f.store.taskRuns.save({ ...conflict, sessionId: run.sessionId, directory: null }), /UNIQUE/);
    f.execution.reconcileSubagentLease({ id: 'child', taskId: task.taskId, taskRunId: run.runId, parentSessionId: run.sessionId, parentCommandId: run.commandId, stopConfirmed: true });
    f.reconcile();
    assert.equal(f.store.taskRuns.get(run.runId)?.stopConfirmed, true);
    assert.throws(() => f.tasks.get(task.taskId), /已删除/);
    assert.deepEqual(f.tasks.executionRecord(task.taskId).forceCancellation, cancelled.forceCancellation);
  } finally { await f.close(); }
});

test('仅恢复或已保存取消意图且未证实停止时可强制取消；按确认范围级联后代', async () => {
  const f = fixture();
  try {
    const { task, run } = f.seed('parent');
    assert.equal(f.tasks.detail(task.taskId).forceCancelScope, undefined);
    await assert.rejects(f.execution.forceCancel(task.taskId, { commandId: 'bad', revision: task.revision, scope: { count: 0, digest: '0'.repeat(64) } }), /只有恢复/);
    f.store.taskRuns.save({ ...run, stopIntent: 'cancel' });
    const initial = f.tasks.detail(task.taskId).forceCancelScope!;
    const child = f.tasks.create({ commandId: 'child', title: '子任务', goal: '子任务', parentTaskId: task.taskId }).task;
    const grandchild = f.tasks.create({ commandId: 'grandchild', title: '后代', goal: '后代', parentTaskId: child.taskId }).task;
    f.tasks.transition(child.taskId, { commandId: 'shared', key: 'shared', kind: 'fixture', summary: '共享执行' }, current => ({ ...current, currentRunId: run.runId, executionTaskId: task.taskId, status: 'waiting' }));
    const input = { commandId: 'force', revision: task.revision, scope: initial };
    await assert.rejects(f.execution.forceCancel(task.taskId, input), { code: 'TASK_CONFLICT' });
    const scope = f.tasks.detail(task.taskId).forceCancelScope!;
    assert.equal(scope.count, 2);
    await f.execution.forceCancel(task.taskId, { ...input, scope });
    assert.equal(f.tasks.get(child.taskId).status, 'cancelled');
    assert.equal(f.tasks.get(child.taskId).forceCancellation?.runId, run.runId);
    assert.equal(f.tasks.get(grandchild.taskId).status, 'cancelled');
    assert.equal(f.tasks.get(grandchild.taskId).forceCancellation, undefined);
  } finally { await f.close(); }
});

for (const mode of ['正常停止', '停止超时', '重启已补证', '重启未补证'] as const) test(`级联取消独立运行的后代及其固定子项：${mode}`, { timeout: 10000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-cascade-'));
  const db = join(root, 'tasks.sqlite');
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const barrier = new Promise<void>(resolve => { release = resolve; });
  let f = fixture(db, () => { entered(); return barrier; });
  try {
    const { task: parent } = f.seed('root', 'recovery', false, ['unconfirmed']);
    const child = f.tasks.create({ commandId: 'child', parentTaskId: parent.taskId, title: '独立执行', goal: '整合' }).task;
    const leaf = f.tasks.create({ commandId: 'leaf', parentTaskId: child.taskId, title: '固定子项', goal: '核对' }).task;
    await f.execution.control(child.taskId, { commandId: 'start', action: 'start', revision: child.revision });
    await started;
    const running = f.tasks.get(child.taskId);
    assert.equal(running.status, 'running');
    assert.equal(f.tasks.executionOwner(leaf.taskId)?.taskId, child.taskId);
    const runId = running.currentRunId!;
    const detail = f.tasks.detail(parent.taskId);
    const cancelling = f.execution.forceCancel(parent.taskId, { commandId: 'force', revision: detail.task.revision, scope: detail.forceCancelScope! });
    const pending = f.store.taskRuns.get(runId)!;
    assert.equal(pending.stopIntent, 'cancel');
    assert.equal(pending.stopConfirmed, false);
    assert.ok(pending.cascadeCancelAt);
    const confirmed = mode === '正常停止' || mode === '重启已补证';
    if (mode.startsWith('重启')) {
      // 已落盘但还没有执行终态回执；只替换旧 PID，重建服务后由调度器核实进程状态。
      f.execution.dispose();
      release();
      await cancelling;
      f.store.taskRuns.save({ ...f.store.taskRuns.get(runId)!, ownerPid: 99999999 });
      await f.close();
      f = fixture(db);
      f.setProcessesStopped(confirmed);
      f.recover();
      assert.equal(f.sends(), 0);
    } else {
      if (confirmed) release();
      await cancelling;
    }
    const run = f.store.taskRuns.get(runId)!;
    assert.equal(run.stopConfirmed, confirmed);
    assert.equal(f.tasks.get(parent.taskId).status, 'cancelled');
    const cancelled = [child, leaf].map(item => f.tasks.get(item.taskId));
    for (const item of cancelled) {
      assert.equal(item.status, 'cancelled');
      if (confirmed) assert.equal(item.forceCancellation, undefined);
      else {
        assert.equal(item.forceCancellation?.runId, runId);
        assert.equal(item.forceCancellation?.at, pending.cascadeCancelAt);
      }
    }
    if (!confirmed) {
      const other = { ...run, runId: 'other', sessionId: 'other' };
      assert.throws(() => f.store.taskRuns.save(other), /task_run_directory_lease/);
      assert.throws(() => f.store.taskRuns.save({ ...other, sessionId: run.sessionId, directory: null }), /UNIQUE/);
      if (mode === '停止超时') { release(); await f.execution.idle(); }
      else { f.setProcessesStopped(true); f.reconcile(); }
      assert.equal(f.store.taskRuns.get(runId)?.stopConfirmed, true);
      assert.deepEqual([child, leaf].map(item => f.tasks.get(item.taskId)), cancelled);
    }
  } finally { release(); await f.close(); await rm(root, { recursive: true, force: true }); }
});

/** 用独立存活的进程作为旧服务，避免把测试主动写入的停止标记当成退出证明。 */
async function withLiveOwner(check: (app: ReturnType<typeof createMultivacApplication>, adapter: FakeCoordinatorAdapter, run: TaskRun, stop: () => Promise<void>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'multivac-live-owner-'));
  const environment = testApplicationEnvironment(root);
  const old = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
  const exited = once(old, 'exit');
  const stop = async () => { old.stdin.end(); await exited; };
  const adapter = new FakeCoordinatorAdapter();
  let app = createMultivacApplication(environment, { coordinatorAdapter: new FakeCoordinatorAdapter() });
  try {
    await app.ready;
    const db = app.paths.databasePath;
    await app.close();
    const f = fixture(db);
    let run: TaskRun;
    try {
      assert.ok(old.pid);
      run = { ...f.seed('live-owner').run, ownerPid: old.pid, directory: { kind: 'task-isolated', path: join(root, 'original') } };
      f.store.taskRuns.save(run);
    } finally { await f.close(); }
    app = createMultivacApplication(environment, { coordinatorAdapter: adapter });
    await app.ready;
    assert.equal(app.tasks.get(run.taskId).status, 'recovery');
    await check(app, adapter, run, stop);
  } finally {
    adapter.releasePromptCompletionBarrier();
    if (old.exitCode === null) await stop();
    if (app.server.listening) app.server.close();
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('级联取消后固定范围的执行方无法再上报或改写子项', { timeout: 15000 }, () => withLiveOwner(async (app, adapter, root) => {
  const branch = app.tasks.create({ commandId: 'branch', title: '分支', goal: '整合', parentTaskId: root.taskId }).task;
  const leaf = app.tasks.create({ commandId: 'leaf', title: '子项', goal: '核对', parentTaskId: branch.taskId }).task;
  adapter.armPromptCompletionBarrier();
  await app.taskExecution.control(branch.taskId, { action: 'start', commandId: 'start', revision: branch.revision });
  await adapter.waitForPromptCompletionBarrierEntry();
  assert.equal(app.tasks.executionOwner(leaf.taskId)?.taskId, branch.taskId);
  await assert.rejects(app.taskExecution.control(leaf.taskId, { commandId: 'duplicate', action: 'start', revision: app.tasks.get(leaf.taskId).revision }), { code: 'TASK_CONFLICT' });
  const session = app.tasks.get(branch.taskId).sessionId!;
  app.artifacts.reportChild(session, 'before', leaf.taskId, '正在处理');
  assert.equal(app.tasks.get(leaf.taskId).executionProgress, 'processing');
  const detail = app.tasks.detail(root.taskId);
  const pending = app.taskExecution.forceCancel(root.taskId, { commandId: 'force', revision: detail.task.revision, scope: detail.forceCancelScope! });
  try {
    assert.throws(() => app.artifacts.reportChild(session, 'during', leaf.taskId, '取消期间改写'), { code: 'INVALID_REQUEST' });
  } finally { adapter.releasePromptCompletionBarrier(); await pending; }
  await app.taskExecution.idle();
  const cancelled = app.tasks.get(leaf.taskId);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(app.tasks.get(branch.taskId).status, 'cancelled');
  assert.throws(() => app.artifacts.reportChild(session, 'after', leaf.taskId, '迟到改写'), { code: 'INVALID_REQUEST' });
  assert.deepEqual(app.tasks.get(leaf.taskId), cancelled);
}));

test('真实 HTTP 强制取消与删除：旧进程退出前目录仍独占，退出后释放且不复活', () => withLiveOwner(async (app, adapter, run, stop) => {
  await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/api/tasks/${run.taskId}`;
  const detail = await (await fetch(url)).json();
  const headers = { 'content-type': 'application/json' };
  const force = await fetch(`${url}/force-cancel`, { method: 'POST', headers,
    body: JSON.stringify({ commandId: 'force', revision: detail.task.revision, scope: detail.forceCancelScope }) });
  assert.equal(force.status, 200);
  const cancelled = (await force.json()).task;
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.forceCancellation.runId, run.runId);
  const deletion = await fetch(url, { method: 'DELETE', headers, body: JSON.stringify({ commandId: 'remove', revision: cancelled.revision }) });
  assert.equal(deletion.status, 200);
  assert.equal((await fetch(url)).status, 404);
  const restart = await fetch(`${url}/control`, { method: 'POST', headers,
    body: JSON.stringify({ commandId: 'restart', revision: cancelled.revision, action: 'resume' }) });
  assert.equal(restart.status, 404);
  const deleted = app.tasks.executionRecord(run.taskId);
  assert.ok(deleted.deletedAt);
  assert.deepEqual(deleted.forceCancellation, cancelled.forceCancellation);
  const other = app.tasks.create({ commandId: 'other', title: '竞争任务', goal: '核对' }).task;
  const candidate = { ...run, runId: 'new-run', taskId: other.taskId, sessionId: 'new-session', commandId: 'new-command' };
  // HTTP 不接受调用方指定目录，直接用同一候选运行在持久化边界验证互斥与释放。
  const claim = () => app.tasks.facts(facts => facts.runs.save(candidate));
  app.taskScheduler.reconcileProcessExits();
  assert.equal(app.tasks.facts(facts => facts.runs.get(run.runId))?.stopConfirmed, false);
  assert.throws(claim, /task_run_directory_lease/);
  assert.equal(app.tasks.detail(other.taskId).runs?.length, 0);
  await stop();
  app.taskScheduler.reconcileProcessExits();
  assert.equal(app.tasks.facts(facts => facts.runs.get(run.runId))?.stopConfirmed, true);
  assert.deepEqual(app.tasks.executionRecord(run.taskId), deleted);
  assert.equal((await fetch(url)).status, 404);
  claim();
  assert.equal(app.tasks.detail(other.taskId).runs?.[0]?.directory?.path, run.directory!.path);
  assert.equal(adapter.calls.some(call => call.method === 'prompt'), false);
}));
