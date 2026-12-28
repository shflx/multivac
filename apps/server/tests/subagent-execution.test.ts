import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import type { CoordinatorRuntimeConfig } from '@multivac/contracts';
function runtimeConfig(_env: object): CoordinatorRuntimeConfig { return { model: { provider: 'fixture', modelId: 'test', thinkingLevel: 'off' }, systemPrompt: '', authorizedContext: [], retry: { enabled: false, maxRetries: 0, baseDelayMs: 1 }, compaction: { enabled: false, reserveTokens: 100, keepRecentTokens: 100 } }; }
import { ExecutionLeaseError } from '../src/application/execution-budget-lease.js';
import { presetAgents } from '../src/modules/agents/agent.js';
import type { SubagentRecord } from '../src/modules/agents/subagent-run.js';
import { SqliteSubagentRepository, SUBAGENT_MIGRATION } from '../src/storage/sqlite-subagent-repository.js';
import { SubagentExecution, boundedSubagentSummary, type SubagentExecutionPorts } from '../src/application/subagent-execution.js';
import type { AssistantSessionRuntime } from '../src/application/assistant-session-runtime.js';

function balance(bytes: number) {
  return { limit: { maxMillis: 10000, maxOutputBytes: 10000 }, used: { millis: 0, bytes }, remainingMillis: 10000, remainingBytes: 10000 - bytes };
}

function fixture(overrides: Partial<SubagentExecutionPorts> = {}, now = Date.now, onSend?: (execution: SubagentExecution, sessionId: string) => void) {
  const db = new DatabaseSync(':memory:'); db.exec(SUBAGENT_MIGRATION);
  const repository = new SqliteSubagentRepository(db);
  const agent = { ...presetAgents('now')[1]!, delegable: true };
  const config = runtimeConfig({});
  let sends = 0, bytes = 0;
  const records: SubagentRecord[] = [];
  const runtime = { commands: {
    send: async () => {
      sends++;
      onSend?.(execution, records[0]!.run.sessionId);
      return { terminalOutcome: 'succeeded' };
    },
    cancel: async () => {},
  } } as unknown as AssistantSessionRuntime;
  const execution = new SubagentExecution(repository, {
    parent: () => ({ commandId: 'parent-turn', taskId: null, taskRunId: null, workingDirectory: { kind: 'temporary', path: '/work' }, remainingMillis: 10000, remainingBytes: 10000 }),
    agent: () => agent,
    prepare: async record => { records.push(record); return { execution: { executor: { agentId: agent.agentId, revision: record.run.agent.revision, name: record.run.agent.name,
      modelProfileId: null, modelName: '冻结模型', provider: 'fixture', modelId: 'test', thinkingLevel: 'off' }, model: config.model, instructions: record.run.agent.instructions }, config }; },
    runtime: () => runtime, stopTools: async () => {}, stopped: () => true, summary: () => '独立结论',
    charge: (record, _phase, _marker, delta, ancestor) => { if (ancestor) repository.save(ancestor); repository.save(record); bytes += delta; return balance(bytes); }, changed: () => {}, ...overrides,
  }, now);
  return { db, repository, execution, agent, records, sends: () => sends, bytes: () => bytes };
}
const input = { agentId: 'general', mode: 'read' as const, goal: '检查引用', context: '仅这些资料', deliverable: '给出结论', reason: '独立检索' };
const tick = () => new Promise(resolve => setImmediate(resolve));

test('独立运行冻结配置；相同工具调用在途共享、完成后只读返回，不重放模型', async () => {
  const world = fixture();
  try {
    const first = world.execution.delegate('parent', 'call', input, new AbortController().signal);
    world.agent.revision = 2; world.agent.instructions = '后来修改';
    const replay = world.execution.delegate('parent', 'call', input, new AbortController().signal);
    const [a, b] = await Promise.all([first, replay]);
    assert.equal(a.id, b.id); assert.equal(a.agent.revision, 1);
    assert.equal(world.records[0]!.run.agent.instructions, '');
    assert.equal(a.status, 'succeeded'); assert.equal(a.stopConfirmed, true);
    assert.equal(a.summary, '独立结论'); assert.equal(world.sends(), 1);
    assert.equal((await world.execution.delegate('parent', 'call', input, new AbortController().signal)).id, a.id);
    assert.equal(world.sends(), 1);
    await assert.rejects(async () => world.execution.delegate('parent', 'call', { ...input, goal: '换参数' }, new AbortController().signal), /参数已变化/);
  } finally { world.db.close(); }
});

test('writeScope 按 mode 校验：只读允许空数组或省略，拒绝占位路径；写入与执行必须非空', async () => {
  const world = fixture();
  try {
    assert.equal((await world.execution.delegate('parent', 'empty', { ...input, writeScope: [] }, new AbortController().signal)).status, 'succeeded');
    await assert.rejects(async () => world.execution.delegate('parent', 'placeholder', { ...input, writeScope: ['.'] }, new AbortController().signal), /须为空数组/);
    await assert.rejects(async () => world.execution.delegate('parent', 'write', { ...input, mode: 'write', writeScope: [] }, new AbortController().signal), /非空 writeScope/);
  } finally { world.db.close(); }
});

test('并发 5 个实际同时准备，第六个拒绝；结束后可继续委派，总次数不限', async () => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const world = fixture({ prepare: async record => { await wait; return { execution: { executor: { agentId: 'general', revision: 1, name: '执行', modelProfileId: null, modelName: 'test', provider: 'fixture', modelId: 'test', thinkingLevel: 'off' }, model: runtimeConfig({}).model, instructions: '' }, config: runtimeConfig({}) }; } });
  try {
    const pending = Array.from({ length: 5 }, (_, i) => world.execution.delegate('parent', String(i), input, new AbortController().signal));
    await tick();
    assert.equal(world.repository.unsettled('parent').length, 5);
    await assert.rejects(async () => world.execution.delegate('parent', 'six', input, new AbortController().signal), /最多并发/);
    release(); await Promise.all(pending);
    assert.equal((await world.execution.delegate('parent', 'later', input, new AbortController().signal)).status, 'succeeded');
  } finally { release(); world.db.close(); }
});

test('父级取消级联停止，未确认的进程保留占用；补停止证明后才释放', async () => {
  let release!: () => void, confirmed = false, stops = 0;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const runtime = { commands: { send: async () => { await waiting; return { terminalOutcome: 'cancelled' }; }, cancel: async () => { stops++; release(); } } } as unknown as AssistantSessionRuntime;
  const world = fixture({ runtime: () => runtime, stopped: () => confirmed });
  try {
    const controller = new AbortController();
    const pending = world.execution.delegate('parent', 'cancel', input, controller.signal);
    await tick(); controller.abort();
    const result = await pending;
    assert.equal(stops, 1); assert.equal(result.status, 'reconcile'); assert.equal(result.stopConfirmed, false);
    assert.equal(world.execution.occupies('parent'), true);
    confirmed = true; world.execution.reconcileStops(); assert.equal(world.execution.occupies('parent'), false);
  } finally { release(); world.db.close(); }
});

test('重启中断未结束运行，回放原调用不重新准备或执行；原智能体受引用保护', async () => {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const world = fixture({ prepare: async () => { await waiting; throw new Error('模拟原进程退出'); }, stopped: () => false });
  try {
    const old = world.execution.delegate('parent', 'restart', input, new AbortController().signal);
    await tick();
    assert.equal(world.execution.usesAgent('general'), true);
    world.execution.recover();
    const restored = fixture();
    try {
      const record = world.repository.byCall('parent', 'restart')!;
      restored.repository.save(record);
      const result = await restored.execution.delegate('parent', 'restart', input, new AbortController().signal);
      assert.equal(result.status, 'interrupted'); assert.equal(result.stopConfirmed, false);
      assert.equal(restored.sends(), 0); assert.match(result.summary, /未自动重放/);
    } finally { restored.db.close(); }
    release(); await old;
  } finally { release(); world.db.close(); }
});

test('输出计入父级；耗尽后阻止后续工具，摘要有界且不拆开代理对', async () => {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const runtime = { commands: { send: async () => { await waiting; return { terminalOutcome: 'succeeded' }; }, cancel: async () => release() } } as unknown as AssistantSessionRuntime;
  const world = fixture({ runtime: () => runtime });
  try {
    const pending = world.execution.delegate('parent', 'meter', input, new AbortController().signal); await tick();
    const id = world.repository.byCall('parent', 'meter')!.run.sessionId;
    const marker = 'native-web:meter';
    world.execution.lease(id, 'starting', marker, 0);
    world.execution.event({ type: 'assistant.tool.started', assistantSessionId: id, occurredAt: 'now', cursor: '1', commandId: null,
      data: { toolCallId: marker, toolName: 'native_web_search', inputText: '', inputTruncated: false } });
    assert.equal(world.execution.lease(id, 'settled', marker, 100), 9900);
    assert.equal(world.repository.bySession(id)!.run.toolCalls, 1);
    world.execution.lease(id, 'starting', 'tool', 0);
    assert.equal(world.bytes(), 100);
    assert.throws(() => world.execution.lease(id, 'progress', 'tool', 10000), /额度/);
    assert.equal(world.repository.bySession(id)!.run.outputBytes, 10100);
    release(); await pending;
    const result = boundedSubagentSummary('😀'.repeat(10000));
    assert.ok(result.summary.length <= 8000); assert.equal(result.summaryTruncated, true);
    assert.ok(!result.summary.includes('\uFFFD'));
  } finally { release(); world.db.close(); }
});

test('模型准入失败明确失败且不换模型；已结束子级不能再次委派', async () => {
  const world = fixture({ prepare: async () => { throw new Error('冻结模型已失效'); } });
  try {
    const run = await world.execution.delegate('parent', 'bad-model', input, new AbortController().signal);
    assert.equal(run.status, 'failed'); assert.match(run.summary, /模型已失效/); assert.equal(world.sends(), 0);
    await assert.rejects(async () => world.execution.delegate(run.sessionId, 'nested', input, new AbortController().signal), /不能再次委派/);
  } finally { world.db.close(); }
});

test('取消异步准备不会提前释放并发占用，准备落定后不启动模型', async () => {
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const world = fixture({ prepare: async () => { await gate; throw new Error('准备已取消'); } });
  try {
    const pending = world.execution.delegate('parent', 'prepare-cancel', input, new AbortController().signal);
    await tick(); const record = world.repository.byCall('parent', 'prepare-cancel')!;
    assert.equal(await world.execution.stop(record.run.id, '父级取消。'), false);
    assert.equal(world.execution.occupies('parent'), true);
    release(); const run = await pending;
    assert.equal(run.status, 'cancelled'); assert.equal(run.stopConfirmed, true); assert.equal(world.sends(), 0);
  } finally { release(); world.db.close(); }
});

test('路径准备期间父级额度耗尽，不保存新委派也不启动模型', async () => {
  let remaining = 10000, release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const world = fixture({ parent: () => ({ commandId: 'parent-turn', taskId: null, taskRunId: null, workingDirectory: { kind: 'temporary', path: '/work' }, remainingMillis: 10000, remainingBytes: remaining }), normalize: async () => gate });
  try {
    const pending = world.execution.delegate('parent', 'admission-budget', input, new AbortController().signal);
    remaining = 0; release();
    await assert.rejects(pending, /剩余额度不足/);
    assert.equal(world.repository.page('parent', 0, 20).total, 0); assert.equal(world.sends(), 0);
  } finally { release(); world.db.close(); }
});

test('模型准备期间共享额度耗尽，发送前再次核对且不调用模型', async () => {
  let remaining = 10000;
  const world = fixture({ charge: (record) => { world.repository.save(record); return balance(10000 - remaining); },
    prepare: async record => {
      remaining = 0;
      return { execution: { executor: { agentId: 'general', revision: 1, name: '执行', modelProfileId: null, modelName: 'test', provider: 'fixture', modelId: 'test', thinkingLevel: 'off' }, model: runtimeConfig({}).model, instructions: '' }, config: runtimeConfig({}) };
    } });
  try {
    const run = await world.execution.delegate('parent', 'dispatch-budget', input, new AbortController().signal);
    assert.equal(world.sends(), 0); assert.equal(run.status, 'exhausted'); assert.match(run.summary, /输出额度已用完/);
  } finally { world.db.close(); }
});

test('模型输出耗尽共享额度会自动取消子级并等待停止确认', async () => {
  let release!: () => void;
  const waiting = new Promise<void>(r => { release = r; });
  let cancelled = false;
  const runtime = { commands: { send: async () => { await waiting; return { terminalOutcome: 'cancelled' }; }, cancel: async () => { cancelled = true; release(); } } } as unknown as AssistantSessionRuntime;
  const world = fixture({ runtime: () => runtime });
  try {
    const pending = world.execution.delegate('parent', 'output-exhausted', input, new AbortController().signal);
    await tick(); const record = world.repository.byCall('parent', 'output-exhausted')!;
    world.execution.event({ type: 'assistant.message.delta', assistantSessionId: record.run.sessionId, data: { delta: 'x'.repeat(10001) } } as any);
    const run = await pending;
    assert.equal(cancelled, true); assert.equal(run.status, 'exhausted'); assert.equal(run.stopConfirmed, true);
    assert.match(run.summary, /输出额度已用完.*已用.*上限.*剩余 0/);
    assert.ok(world.bytes() > 10000); assert.equal(world.execution.occupies('parent'), false);
  } finally { release(); world.db.close(); }
});

test('准入等待 31 秒后仍可运行至父级第 60 秒，时间用完不误报输出', async () => {
  let now = 0;
  const world = fixture({
    parent: () => {
      const remainingMillis = 60000 - now;
      if (now === 31000) now += 7;
      return { commandId: 'turn', taskId: null, taskRunId: null, workingDirectory: { kind: 'temporary', path: '/work' }, remainingMillis, remainingBytes: 10000 };
    },
    normalize: async () => { now = 31000; },
  }, () => now, (execution, sessionId) => {
    now = 59999;
    assert.equal(execution.remainingMillis(sessionId), 1);
    now = 60000;
    execution.event({ type: 'assistant.message.delta', assistantSessionId: sessionId, occurredAt: 'now', cursor: '1', commandId: null,
      data: { delta: 'x', runtimeSessionId: 'runtime', messageId: 'message' } });
  });
  try {
    const run = await world.execution.delegate('parent', 'delay', input, new AbortController().signal);
    assert.equal(world.sends(), 1);
    assert.equal(run.maxMillis, 60000);
    assert.equal(run.status, 'exhausted');
    assert.match(run.summary, /时间已用完.*已用 60000.*上限 60000.*剩余 0/);
  } finally { world.db.close(); }
});

for (const [error, status, reason] of [
  [new ExecutionLeaseError('parent-ended', '父级轮次已结束，请重新发起委派。'), 'cancelled', /父级轮次已结束/],
  [new ExecutionLeaseError('lease', '任务执行租约已失效。'), 'failed', /租约已失效/],
  [new Error('存储异常'), 'failed', /记账失败/],
] as const) test(`${error.message}不会误报额度耗尽`, async () => {
  const world = fixture({ charge: () => { throw error; } });
  try {
    const run = await world.execution.delegate('parent', 'lost', input, new AbortController().signal);
    assert.equal(run.status, status);
    assert.match(run.summary, reason);
    assert.match(run.summary, /剩余 10000/);
  } finally { world.db.close(); }
});

function treeFixture() {
  const sends = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  const unconfirmed = new Set<string>();
  const world = fixture({
    runtime: ({ run }) => ({ commands: {
      send: async () => {
        const gate = Promise.withResolvers<void>();
        sends.set(run.sessionId, gate);
        await gate.promise;
        return { terminalOutcome: 'succeeded' };
      },
      cancel: async () => sends.get(run.sessionId)?.resolve(),
    } } as unknown as AssistantSessionRuntime),
    stopped: id => !unconfirmed.has(id),
  });
  const signal = new AbortController().signal;
  const delegate = (parent: string, call: string) => world.execution.delegate(parent, call, input, signal);
  return { ...world, sends, unconfirmed, delegate, signal };
}

test('整树五个占用，第六个无论从哪层发起均立即拒绝；根停止自上而下，补证自下而上', async () => {
  const w = treeFixture();
  try {
    const first = w.delegate('root', 'one'); await tick();
    const id = w.repository.byCall('root', 'one')!.run.sessionId;
    await assert.rejects(w.execution.delegate(id, 'write', { ...input, mode: 'write', writeScope: ['.'] }, w.signal), /方式不得超过/);
    const children = Array.from({ length: 4 }, (_, i) => w.delegate(id, String(i))); await tick();
    const leaf = w.repository.byCall(id, '0')!.run.sessionId;
    w.unconfirmed.add(leaf);
    for (const parent of ['root', id]) await assert.rejects(w.delegate(parent, 'six'), /最多并发 5/);
    await assert.rejects(w.execution.stopParent('root'), /停止尚未确认/);
    await Promise.all(children);
    assert.equal((await first).stopConfirmed, false);
    w.execution.reconcileStops();
    assert.deepEqual(new Set(w.repository.unsettled().map(r => r.run.sessionId)), new Set([id, leaf]));
    w.unconfirmed.clear(); w.execution.reconcileStops();
    assert.equal(w.repository.unsettled().length, 0);
  } finally { w.db.close(); }
});

test('上级先结束时停止遗留后代；重启两层均中断且停止证明不能跳过后代', async () => {
  const w = treeFixture(), restarted = treeFixture();
  try {
    const first = w.delegate('root', 'one'); await tick();
    const id = w.repository.byCall('root', 'one')!.run.sessionId;
    const second = w.delegate(id, 'two'); await tick();
    const leaf = w.repository.byCall(id, 'two')!.run.sessionId;
    for (const record of w.repository.unsettled()) restarted.repository.save(record);
    w.sends.get(id)!.resolve();
    assert.equal((await first).status, 'succeeded');
    assert.equal((await second).status, 'cancelled');
    assert.equal(w.repository.unsettled().length, 0);
    restarted.unconfirmed.add(leaf);
    restarted.execution.recover(); restarted.execution.reconcileStops();
    assert.deepEqual(restarted.repository.unsettled().map(r => r.run.status), ['interrupted', 'interrupted']);
    assert.equal(restarted.sends.size, 0);
    restarted.unconfirmed.clear(); restarted.execution.reconcileStops();
    assert.equal(restarted.repository.unsettled().length, 0);
  } finally { w.db.close(); restarted.db.close(); }
});

test('旧运行没有层级和根字段时按第一层解码，整树查询保留旧记录', async () => {
  const w = fixture();
  try {
    const run = await w.execution.delegate('root', 'one', input, new AbortController().signal);
    w.db.exec("UPDATE subagent_run SET record_json=json_remove(record_json, '$.run.depth', '$.run.rootSessionId', '$.run.rootCommandId')");
    const page = w.repository.listPage({ rootSessionId: 'root', offset: 0, limit: 10 });
    assert.equal(page.total, 1);
    assert.deepEqual(page.items[0]!.run, run);
  } finally { w.db.close(); }
});

test('第二层受上级余额限制；结算耗尽上级时停止同级其他后代，根只计一次', async () => {
  const w = treeFixture();
  try {
    const first = w.delegate('root', 'one'); await tick();
    const upper = w.repository.byCall('root', 'one')!;
    upper.run.maxOutputBytes = 200; w.repository.save(upper);
    const id = upper.run.sessionId;
    const children = [w.delegate(id, 'a'), w.delegate(id, 'b')]; await tick();
    const leaf = w.repository.byCall(id, 'a')!.run;
    assert.equal(leaf.maxOutputBytes, 200);
    w.execution.lease(id, 'progress', 'own', 50);
    assert.equal(w.execution.lease(leaf.sessionId, 'settled', 'result', 150), 0);
    const results = await Promise.all(children);
    assert.ok(results.every(run => run.stopConfirmed));
    assert.equal(results[1]!.status, 'cancelled');
    assert.equal((await first).status, 'exhausted');
    assert.equal(w.bytes(), 200);
  } finally { w.db.close(); }
});
