import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TaskService } from '../src/application/task-service.js';
import { TaskExecutionService } from '../src/application/task-execution-service.js';
import { TaskScheduler } from '../src/application/task-scheduler.js';
import { AssistantEventStream } from '../src/application/assistant-event-stream.js';
import { WorkbenchEvents } from '../src/application/workbench-events.js';
import { SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'multivac-task-scheduler-'));
  const store = new SqliteAssistantStore(join(root, 'db.sqlite'));
  const events = new WorkbenchEvents();
  const stream = new AssistantEventStream();
  // 任务提交后显式唤醒调度，与装配方一致；调度器在下方创建。
  const tasks: TaskService = new TaskService({ afterCommit: () => scheduler?.wake(), facts: store.taskFacts, requireProject: () => {}, events });
  let scheduler: TaskScheduler | undefined;
  const launches: string[] = [];
  let cursor = 0;
  const execution = new TaskExecutionService({ settleArtifacts: async () => {}, tasks, runs: store.taskRuns, events: stream,
    prepare: async (task) => { launches.push(task.taskId); return { directory: { kind: 'task-isolated', path: join(root, task.taskId) }, baseline: null }; },
    createSession: async () => {}, runtime: () => ({ commands: {
      currentPromptCommandId: () => null,
      cancel: async () => { throw new Error('没有正在运行的模型'); },
      send: async (command) => {
        stream.publish({ cursor: String(++cursor), eventId: `e${cursor}`, assistantSessionId: command.assistantSessionId, commandId: command.commandId, type: 'assistant.command.handed_to_pi', data: { kind: 'send', dispatchMode: 'prompt' }, occurredAt: new Date().toISOString() });
        return { commandId: command.commandId, assistantSessionId: command.assistantSessionId, kind: 'send', status: 'terminal', terminalOutcome: 'succeeded', error: null, runtimeSessionId: 'pi', runtimeEntryId: 'entry', runtimeTurnRef: null, createdAt: '', updatedAt: '' };
      },
    } }),
  });
  scheduler = new TaskScheduler(tasks, execution, store.taskRuns, store.taskRuntime).start();
  return { root, store, tasks, execution, scheduler, launches, async close() { await execution.idle(); scheduler!.dispose(); execution.dispose(); store.close(); await rm(root, { recursive: true, force: true }); } };
}

test('确定性优先级、依赖与共享预算，不以呈现列数限制并行', async () => {
  const f = await fixture();
  try {
    const low = f.tasks.create({ commandId: 'low', title: '低', goal: '核对', priority: 'low' }).task;
    const high = f.tasks.create({ commandId: 'high', title: '高', goal: '核对', priority: 'high' }).task;
    await Promise.all([f.execution.control(low.taskId, { commandId: 'sl', revision: 1, action: 'start' }), f.execution.control(high.taskId, { commandId: 'sh', revision: 1, action: 'start' })]);
    await f.execution.idle();
    assert.deepEqual(f.launches, [high.taskId, low.taskId]);
    const dependent = f.tasks.create({ commandId: 'dep', title: '依赖', goal: '核对', dependencyIds: [high.taskId] }).task;
    await f.execution.control(dependent.taskId, { commandId: 'sd', revision: 1, action: 'start' });
    await f.execution.idle();
    assert.equal(f.tasks.get(dependent.taskId).status, 'queued');
    assert.match(f.tasks.get(dependent.taskId).reason, /前置/);
    f.tasks.transition(high.taskId, { commandId: 'verified', key: 'verified', kind: 'verified', summary: '测试中由验证用例完成前置。' }, (task) => ({ ...task, status: 'done', completedAt: new Date().toISOString() }));
    await Promise.resolve(); await f.execution.idle();
    assert.equal(f.tasks.get(dependent.taskId).status, 'waiting');
    const parent = f.tasks.create({ commandId: 'budget', title: '预算', goal: '核对', budget: { maxRuns: 1, maxMillis: 900000, maxOutputBytes: 4096 } }).task;
    const child = f.tasks.create({ commandId: 'child', title: '子任务', goal: '核对', parentTaskId: parent.taskId }).task;
    await f.execution.control(child.taskId, { commandId: 'sc', revision: 1, action: 'start' }); await f.execution.idle();
    await assert.rejects(f.execution.control(parent.taskId, { commandId: 'conflict', revision: 1, action: 'start' }), /子任务.*waiting/);
    f.tasks.transition(child.taskId, { commandId: 'child-verified', key: 'verified', kind: 'verified', summary: '测试中子任务已交付。' }, task => ({ ...task, status: 'done', completedAt: new Date().toISOString() }));
    await f.execution.control(parent.taskId, { commandId: 'sp', revision: 1, action: 'start' }); await f.execution.idle();
    assert.equal(f.tasks.get(parent.taskId).status, 'paused');
    assert.match(f.tasks.get(parent.taskId).reason, /执行次数已用完.*继续任务/);
    assert.equal(f.tasks.get(parent.taskId).pauseSource, 'budget');
    await assert.rejects(Promise.resolve().then(() => f.tasks.update(child.taskId, { commandId: 'move', revision: f.tasks.get(child.taskId).revision, patch: { parentTaskId: null } })), /共享预算|终态|历史/);
  } finally { await f.close(); }
});

test('用户暂停与前置取消不会自动恢复或满足依赖，排队取消不创建运行', async () => {
  const f = await fixture();
  try {
    const before = f.tasks.create({ commandId: 'before', title: '前置', goal: '核对' }).task;
    const task = f.tasks.create({ commandId: 'after', title: '后续', goal: '核对', dependencyIds: [before.taskId] }).task;
    await f.execution.control(task.taskId, { commandId: 'start', revision: 1, action: 'start' });
    await f.execution.control(task.taskId, { commandId: 'pause', revision: f.tasks.get(task.taskId).revision, action: 'pause' });
    f.scheduler.drain();
    assert.equal(f.tasks.get(task.taskId).status, 'paused');
    assert.equal(f.launches.length, 0);
    await f.execution.control(before.taskId, { commandId: 'cancel-before', revision: 1, action: 'cancel' });
    await f.execution.control(task.taskId, { commandId: 'resume', revision: f.tasks.get(task.taskId).revision, action: 'resume' });
    f.scheduler.drain();
    assert.match(f.tasks.get(task.taskId).reason, /前置任务目前已取消/);
    await f.execution.control(task.taskId, { commandId: 'cancel', revision: f.tasks.get(task.taskId).revision, action: 'cancel' });
    assert.equal(f.tasks.get(task.taskId).status, 'cancelled');
    assert.equal(f.store.taskRuns.active().length, 0);
  } finally { await f.close(); }
});

test('单实例所有权与工具租约失效时阻止副作用', async () => {
  const f = await fixture();
  try {
    assert.throws(() => new TaskScheduler(f.tasks, new TaskExecutionService({ settleArtifacts: async () => {}, tasks: f.tasks, runs: f.store.taskRuns, events: new AssistantEventStream(), prepare: async () => { throw new Error(); }, createSession: async () => {}, runtime: () => { throw new Error(); } }), f.store.taskRuns, f.store.taskRuntime).start(), /调度权/);
    f.tasks.facts(() => f.store.taskRuntime.claim('another-owner', process.pid));
    await assert.rejects(f.execution.control(f.tasks.create({ commandId: 'c', title: '租约', goal: '核对' }).task.taskId, { commandId: 's', revision: 1, action: 'start' }), /租约/);
  } finally { await f.close(); }
});

test('重启不重放结果不明的执行，保留目录租约与恢复状态', async () => {
  const f = await fixture();
  let second: TaskScheduler | undefined;
  let execution: TaskExecutionService | undefined;
  try {
    const dependency = f.tasks.create({ commandId: 'dependency', title: '前置', goal: '核对' }).task;
    const task = f.tasks.create({ commandId: 'old', title: '旧执行', goal: '核对', dependencyIds: [dependency.taskId] }).task;
    await f.execution.control(task.taskId, { commandId: 'start-old', revision: 1, action: 'start' });
    f.scheduler.dispose(); f.execution.dispose();
    const run = f.store.taskRuns.get(f.tasks.get(task.taskId).currentRunId!)!;
    f.tasks.facts(() => f.store.taskRuns.save({ ...run, hasStarted: true, startedAt: new Date(Date.now() - 90000).toISOString(), nativeLeaseFenced: true, ownerPid: 99999999, nativePendingIds: ['unconfirmed-tool'], directory: { kind: 'task-isolated', path: join(f.root, 'old-directory') } }));
    execution = new TaskExecutionService({ settleArtifacts: async () => {}, tasks: f.tasks, runs: f.store.taskRuns, events: new AssistantEventStream(), prepare: async () => { throw new Error('不得重放'); }, createSession: async () => { throw new Error('不得重放'); }, runtime: () => { throw new Error('不得重放'); } });
    second = new TaskScheduler(f.tasks, execution, f.store.taskRuns, f.store.taskRuntime).start();
    second.drain();
    assert.equal(f.tasks.get(task.taskId).status, 'recovery');
    assert.equal(f.store.taskRuns.get(run.runId)?.stopConfirmed, false);
    assert.equal(f.store.taskRuns.active().length, 1);
    await assert.rejects(execution.control(task.taskId, { commandId: 'unsafe-resume', revision: f.tasks.get(task.taskId).revision, action: 'resume' }), /未确认停止/);
    assert.equal(f.launches.length, 0);
    const before = execution.budget(task.taskId).used.millis;
    assert.ok(before >= 90000);
    f.tasks.facts(() => f.store.taskRuns.save({ ...f.store.taskRuns.get(run.runId)!, nativePendingIds: [] }));
    second.reconcileProcessExits();
    const confirmed = f.store.taskRuns.get(run.runId)!;
    assert.equal(confirmed.stopConfirmed, true);
    assert.ok(confirmed.elapsedMs! >= before);
    second.reconcileProcessExits();
    assert.equal(execution.budget(task.taskId).used.millis, confirmed.elapsedMs);
  } finally { second?.dispose(); execution?.dispose(); await f.close(); }
});

test('审核中放行依赖，退回后排队任务重新等待，已开始的后续不回滚', async () => {
  const f = await fixture();
  try {
    const before = f.tasks.create({ commandId: 'review-before', title: '前置', goal: '核对' }).task;
    const gate = f.tasks.create({ commandId: 'other-gate', title: '其他前置', goal: '核对' }).task;
    const first = f.tasks.create({ commandId: 'review-first', title: '可推进后续', goal: '核对', dependencyIds: [before.taskId] }).task;
    const second = f.tasks.create({ commandId: 'review-second', title: '仍需等待后续', goal: '核对', dependencyIds: [before.taskId, gate.taskId] }).task;
    for (const task of [first, second]) await f.execution.control(task.taskId, { commandId: `start-${task.taskId}`, revision: 1, action: 'start' });
    await f.execution.idle();
    assert.equal(f.launches.length, 0);
    f.tasks.transition(before.taskId, { commandId: 'review', key: 'review', kind: 'request', summary: '前置已交付，进入审核。' }, (task) => ({ ...task, status: 'review' }));
    await Promise.resolve(); await f.execution.idle();
    assert.deepEqual(f.launches, [first.taskId]);
    assert.equal(f.tasks.get(second.taskId).status, 'queued');
    const started = f.tasks.get(first.taskId);
    f.tasks.transition(before.taskId, { commandId: 'changes', key: 'changes', kind: 'decision', summary: '用户要求修改。' }, (task) => ({ ...task, status: 'paused' }));
    f.tasks.transition(gate.taskId, { commandId: 'gate-done', key: 'gate-done', kind: 'verified', summary: '其他前置完成。' }, (task) => ({ ...task, status: 'done' }));
    await Promise.resolve(); await f.execution.idle();
    assert.deepEqual(f.tasks.get(first.taskId), started);
    assert.equal(f.tasks.get(second.taskId).status, 'queued');
    assert.match(f.tasks.get(second.taskId).reason, /前置任务目前已暂停/);
    assert.equal(f.tasks.relations(first.taskId).summary.dependencies.done, 0);
    f.tasks.transition(before.taskId, { commandId: 'review-again', key: 'review-again', kind: 'request', summary: '重新交付审核。' }, (task) => ({ ...task, status: 'review' }));
    await Promise.resolve(); await f.execution.idle();
    assert.deepEqual(f.launches, [first.taskId, second.taskId]);
  } finally { await f.close(); }
});

test('构造调度器不取得调度权也不接入执行；只能显式启动一次，释放后归还调度权', async () => {
  const f = await fixture();
  try {
    f.scheduler.dispose();
    assert.equal(f.store.taskRuntime.owner(), null);
    const idle = new TaskScheduler(f.tasks, f.execution, f.store.taskRuns, f.store.taskRuntime);
    assert.equal(f.store.taskRuntime.owner(), null);
    assert.throws(() => idle.assertOwner(), /调度租约已失效/);
    idle.start();
    assert.equal(f.store.taskRuntime.owner()?.ownerId, f.execution.ownerId);
    assert.throws(() => idle.start(), /已经启动/);
    idle.dispose();
    assert.equal(f.store.taskRuntime.owner(), null);
  } finally { await f.close(); }
});

test('缺少执行方式的历史排队 Run 不静默采用新后端，停止核对后显式继续才建 workspace Run', async () => {
  const f = await fixture();
  let execution: TaskExecutionService | undefined;
  let scheduler: TaskScheduler | undefined;
  try {
    const dependency = f.tasks.create({ commandId: 'legacy-dependency', title: '前置', goal: '等待前置' }).task;
    const task = f.tasks.create({ commandId: 'legacy-task', title: '历史排队任务', goal: '保留旧方式', dependencyIds: [dependency.taskId] }).task;
    await f.execution.control(task.taskId, { commandId: 'queue-old', revision: task.revision, action: 'start' });
    f.scheduler.dispose(); f.execution.dispose();
    const old = f.store.taskRuns.get(f.tasks.get(task.taskId).currentRunId!)!;
    delete old.executionMode;
    old.ownerPid = 99999999;
    old.directory = { kind: 'worktree', path: join(f.root, 'old-worktree') };
    f.store.taskRuns.save(old);
    execution = new TaskExecutionService({ settleArtifacts: async () => {}, tasks: f.tasks, runs: f.store.taskRuns, events: new AssistantEventStream(),
      prepare: async () => { throw new Error('不能重放旧执行'); }, createSession: async () => {}, runtime: () => { throw new Error('不能派发'); } });
    scheduler = new TaskScheduler(f.tasks, execution, f.store.taskRuns, f.store.taskRuntime).start();
    scheduler.drain();
    assert.equal(f.tasks.get(task.taskId).status, 'recovery');
    assert.equal(f.store.taskRuns.get(old.runId)!.executionMode, undefined);
    assert.equal(f.store.taskRuns.get(old.runId)!.stopConfirmed, true);
    assert.equal(f.launches.length, 0);
    await execution.control(task.taskId, { commandId: 'explicit-resume', revision: f.tasks.get(task.taskId).revision, action: 'resume' });
    const next = f.store.taskRuns.get(f.tasks.get(task.taskId).currentRunId!)!;
    assert.notEqual(next.runId, old.runId);
    assert.equal(next.executionMode, 'workspace');
    assert.equal(next.sessionId, old.sessionId);
    assert.deepEqual(next.directory, old.directory);
    assert.equal(f.store.taskRuns.get(old.runId)!.executionMode, undefined);
    assert.equal(f.launches.length, 0);
  } finally { scheduler?.dispose(); execution?.dispose(); await f.close(); }
});
