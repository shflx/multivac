import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { measuredUsage, type UsageIdentity } from '../src/modules/usage/model-usage.js';
import { SqliteUsageRepository } from '../src/storage/sqlite-usage-repository.js';
import { ModelUsageService } from '../src/application/model-usage-service.js';
import { usageModelRuntime } from '../src/runtime/executors/usage-model-runtime.js';

const response = (extra = {}) => ({ role: 'assistant', stopReason: 'stop', timestamp: 1000,
  usage: { input: 100, cacheWrite: 20, cacheRead: 80, output: 40, reasoning: 10, totalTokens: 240 }, ...extra });
const identity = (sessionId: string): Omit<UsageIdentity, 'provider' | 'modelId' | 'runtimeSessionId'> => ({ sessionId, sessionTitle: sessionId,
  projectId: null, projectKnown: true, projectName: null, source: sessionId === 'global' ? 'multivac' : sessionId === 'task' ? 'task' : 'session' });

test('权威 usage 不依赖费用，缓存写入并入输入，推理不重复相加', () => {
  assert.deepEqual(measuredUsage(response()).tokens, { input: 120, cacheRead: 80, output: 40, total: 240 });
  assert.equal(measuredUsage(response()).raw?.reasoning, 10);
  assert.equal(measuredUsage(new Error('SDK rejected')).outcome, 'failed');
  assert.equal(measuredUsage(response({ role: 'toolResult' })).tokens, null);
  for (const usage of [undefined, { input: -1 }, { ...response().usage, totalTokens: 241 }, { ...response().usage, reasoning: 41 }, { ...response().usage, input: NaN }]) {
    assert.equal(measuredUsage(response({ usage })).tokens, null);
  }
});

test('1 小时缓存写入只保存有效子集，缺失或异常不影响总量', () => {
  for (const [cacheWrite1h, expected] of [
    [0, 0], [8, 8], [20, 20], [undefined, undefined], [-1, undefined], [21, undefined], [0.5, undefined], [NaN, undefined],
  ]) {
    const measured = measuredUsage(response({ usage: { ...response().usage, cacheWrite1h } }));
    assert.deepEqual(measured.tokens, { input: 120, cacheRead: 80, output: 40, total: 240 });
    assert.equal(measured.raw?.cacheWrite1h, expected);
  }
});

test('失败取消的正数 usage 计入，全零对象不能当作真实零的证据', () => {
  assert.equal(measuredUsage(response({ stopReason: 'aborted' })).tokens?.total, 240);
  assert.equal(measuredUsage(response({ stopReason: 'error' })).tokens?.total, 240);
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
  assert.equal(measuredUsage(response({ stopReason: 'error', usage: zero })).tokens, null);
  assert.equal(measuredUsage(response({ stopReason: 'aborted', usage: zero })).tokens, null);
  const uncertainZero = measuredUsage(response({ usage: zero }));
  assert.equal(uncertainZero.tokens, null);
  assert.equal(uncertainZero.raw?.totalTokens, 0);
  assert.equal(uncertainZero.outcome, 'succeeded');
});

test('同轮三个来源多次请求、重复终态与仓库恢复不重计，归属冻结', () => {
  const db = new DatabaseSync(':memory:');
  const repo = new SqliteUsageRepository(db);
  const service = new ModelUsageService(repo, identity, () => '2026-10-02T00:00:00.000Z');
  try {
    for (const session of ['global', 'work', 'task']) {
      for (let i = 0; i < 3; i++) {
        const finish = service.begin(session, `pi-${session}`, { provider: 'p', id: 'm' });
        const message = response(); finish(message); finish(message);
      }
    }
    assert.equal(repo.records().length, 9);
    assert.equal(repo.records().reduce((sum, record) => sum + record.tokens!.total, 0), 2160);
    assert.deepEqual(new Set(repo.records().map(record => record.source)), new Set(['multivac', 'session', 'task']));
    const recovered = new SqliteUsageRepository(db);
    for (const record of repo.records()) recovered.put({ ...record, sessionTitle: '改名后', projectId: 'moved', tokens: null });
    assert.equal(recovered.records().length, 9);
    assert.equal(recovered.records()[0].projectId, null);
    assert.notEqual(recovered.records()[0].sessionTitle, '改名后');
    assert.throws(() => recovered.put({ ...recovered.records()[0]!, sessionId: 'another-session' }), /身份冲突/);
    const before = repo.records().length;
    const startedAt = repo.collectionStartedAt();
    const disabled = new ModelUsageService(repo, identity, undefined, false);
    disabled.begin('disabled', 'pi-disabled', { provider: 'p', id: 'm' })(response());
    assert.equal(repo.records().length, before);
    assert.equal(repo.collectionStartedAt(), startedAt);
  } finally { db.close(); }
});

test('运行时只调用一次原实现，complete 与 stream 终态均采集且不改写模型响应', async () => {
  const db = new DatabaseSync(':memory:');
  const service = new ModelUsageService(new SqliteUsageRepository(db), identity);
  let calls = 0;
  const runtime = {
    complete: async () => { calls++; return response(); },
    stream: () => {
      calls++;
      const message = response();
      return { result: async () => message, async *[Symbol.asyncIterator]() { yield { type: 'done', message }; } };
    },
  } as unknown as ModelRuntime;
  const wrapped = usageModelRuntime(runtime, 'work', 'pi-work', service);
  try {
    const complete = await (wrapped.complete as Function)({ provider: 'p', id: 'm' }, {});
    const stream = (wrapped.stream as Function)({ provider: 'p', id: 'm' }, {});
    for await (const event of stream) assert.deepEqual(event.message, response());
    await stream.result();
    assert.deepEqual(complete, response());
    assert.equal(calls, 2);
    assert.equal(service.repository.records().length, 2);
  } finally { db.close(); }
});

test('同一会话的并发请求按开始时的用途记账，保留时长明细和未知用途的旧记录', async () => {
  const db = new DatabaseSync(':memory:');
  const repo = new SqliteUsageRepository(db);
  const service = new ModelUsageService(repo, identity);
  const runtime = { completeSimple: async () => response({ usage: { ...response().usage, cacheWrite1h: 8 } }) } as unknown as ModelRuntime;
  let compacting = true;
  const session = usageModelRuntime(runtime, 'work', 'pi-work', service, () => compacting ? 'compaction' : 'conversation');
  const progress = usageModelRuntime(runtime, 'work', 'pi-work', service, () => 'progress_summary');
  const call = (model: ModelRuntime) => model.completeSimple({ id: 'm', provider: 'p' } as never, { messages: [] });
  try {
    const summary = call(session);
    assert.equal(repo.records()[0]!.purpose, 'compaction');
    compacting = false;
    await Promise.all([summary, call(session), call(progress)]);
    const records = repo.records();
    assert.deepEqual(records.map(r => r.purpose).sort(), ['compaction', 'conversation', 'progress_summary']);
    assert.ok(records.every(r => r.raw?.cacheWrite1h === 8 && r.tokens?.total === 240));

    const { purpose, ...legacy } = records[0]!;
    repo.put({ ...legacy, requestId: 'legacy', ...measuredUsage(response()) });
    const saved = repo.records().find(r => r.requestId === 'legacy')!;
    assert.equal(saved.purpose, undefined);
    assert.equal(saved.raw?.cacheWrite1h, undefined);
    assert.equal(saved.tokens?.total, 240);
  } finally { db.close(); }
});

test('调用拒绝和未收到终态保留请求，迟到终态不能被无用量记录降级', () => {
  const db = new DatabaseSync(':memory:');
  const repo = new SqliteUsageRepository(db);
  const service = new ModelUsageService(repo, identity);
  try {
    service.begin('work', 'pi', { provider: 'p', id: 'm' })(undefined, new Error('cancelled'));
    service.begin('work', 'pi', { provider: 'p', id: 'm' });
    assert.equal(repo.records().length, 2);
    assert.ok(repo.records().every(record => record.tokens === null));
    const pending = repo.records().find(record => record.outcome === 'pending')!;
    repo.put({ ...pending, ...measuredUsage(response()) });
    repo.put(pending);
    assert.equal(repo.records().find(record => record.requestId === pending.requestId)?.tokens?.total, 240);
  } finally { db.close(); }
});
