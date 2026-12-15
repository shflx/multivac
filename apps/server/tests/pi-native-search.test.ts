import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { WEB_TOOLS } from '../src/application/internal-tools/web-tools.js';
import { ExecutionDiagnostics } from '../src/application/execution-diagnostics.js';
import { WebAccessService } from '../src/application/web-access-service.js';
import type { SearchActivity } from '../src/modules/web/native-search.js';
import type { WebBinding } from '../src/runtime/executors/pi-web-request.js';
import { observedModelRuntime } from '../src/runtime/executors/observed-model-runtime.js';
import { captureResponses, controlledModel, responsesSDK, terminal, searchItem, citedItem, completedItems, toolItem, hostedUsage } from './fixtures/responses-stream.js';

const tools = WEB_TOOLS.map(({ name, description, parameters }) => ({ name, description, parameters }));
const context = { messages: [{ role: 'system' as const, timestamp: 1, content: '规则', toolsAdded: tools }] };
const model = { ...controlledModel, compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true } };
function harness(diagnostics?: ExecutionDiagnostics) {
  const activities: SearchActivity[] = [], phases: string[] = [];
  let independent = 0;
  const controller = new AbortController();
  const budget = { lease: (session: string, phase: string) => { assert.equal(session, 'assistant'); phases.push(phase); return 50000; }, remainingMillis: () => 30000 };
  const access = new WebAccessService({ id: 'deepseek', search: async () => { independent++; return []; }, fetch: async () => assert.fail() }, budget);
  const flags = { enabled: true, configured: false };
  const binding: WebBinding = { piSessionId: 'pi', selection: { provider: model.provider, modelId: model.id, protocol: model.api, thinkingLevel: 'off',
    resolvedEndpoint: model.baseUrl, source: 'controlled', nativeWebSearch: true }, activeTools: tools.map(t => t.name), publish: event => activities.push(event),
    host: { flags: async () => flags, acquire: (session, id, signal) => access.acquireNative(session, id, signal, budget) } };
  const raw = { streamSimple: responsesSDK.streamSimple, stream: responsesSDK.stream,
    complete: (...args: unknown[]) => responsesSDK.stream(...args).result(), completeSimple: (...args: unknown[]) => responsesSDK.streamSimple(...args).result() } as unknown as ModelRuntime;
  const runtime = observedModelRuntime(() => raw, 'assistant', diagnostics, () => binding);
  const options = { apiKey: 'offline', sessionId: 'pi', signal: controller.signal };
  return { runtime, options, activities, phases, binding, flags, controller, budget, access, independent: () => independent };
}

for (const enabled of [true, false]) test(`原生 wire，诊断=${enabled}，混合调用与引用聚合`, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'native-web-'));
  const diagnostics = enabled ? new ExecutionDiagnostics(directory, sessionId => ({ sessionId, kind: 'task' }), { heartbeatMs: 0 }) : undefined;
  try {
    const h = harness(diagnostics);
    const items = [searchItem, citedItem, toolItem];
    const events = [...completedItems(items), terminal('response.completed', { usage: hostedUsage }, items)];
    const wire = captureResponses(events, { fragmented: true });
    const before = structuredClone(context);
    let hooks = 0;
    const result = await h.runtime.streamSimple(model as never, context, { ...h.options, fetch: wire.fetch,
      onProviderStreamEvent: () => { hooks++; }, onPayload: async payload => ({ ...payload as object, instructions: '保留' }) }).result();
    assert.equal(result.stopReason, 'toolUse', result.errorMessage);
    assert.equal(hooks, events.length);
    assert.equal(wire.requests.length, 1);
    const { url, body } = wire.requests[0]!;
    assert.equal(url, model.baseUrl + '/responses');
    assert.equal(body.instructions, '保留');
    const all = [...body.tools, ...body.input.flatMap((item: any) => item.tools ?? [])];
    assert.deepEqual(all.filter(t => t.type === 'web_search'), [{ type: 'web_search' }]);
    assert.equal(all.some(t => t.name === 'web_search'), false);
    assert.equal(all.find(t => t.name === 'web_fetch').strict, false);
    assert.deepEqual(context, before);
    assert.deepEqual(h.activities.map(a => a.phase), ['started', 'ended']);
    assert.equal(h.phases.at(-1), 'settled');
    assert.equal(h.independent(), 0);
  } finally { diagnostics?.close(); await rm(directory, { recursive: true, force: true }); }
});

for (const scenario of ['disabled', 'unsupported', 'removed', 'inactive', 'summary', 'compaction', 'title', 'warming', 'complete', 'completeSimple', 'stream', 'only-search', 'no-tools']) {
  test(`声明矩阵：${scenario}`, async () => {
    const h = harness();
    if (scenario === 'disabled') h.flags.enabled = false;
    if (scenario === 'unsupported') h.binding.selection.nativeWebSearch = false;
    if (scenario === 'inactive') h.binding.activeTools = [];
    if (['summary', 'compaction', 'title'].includes(scenario)) h.options.sessionId = scenario;
    const wire = captureResponses([terminal()]);
    const input = scenario === 'removed' ? { messages: [...context.messages, { role: 'system' as const, timestamp: 2, content: '', toolsRemoved: [{ name: 'web_search' }] }] }
      : scenario === 'only-search' ? { messages: [], tools: tools.slice(0, 1) } : scenario === 'no-tools' ? { messages: [] } : context;
    const options = { ...h.options, fetch: wire.fetch, ...(scenario === 'warming' ? { signal: undefined } : {}) };
    const result = scenario === 'complete' || scenario === 'completeSimple' ? await h.runtime[scenario](model as never, input, options)
      : await h.runtime[scenario === 'stream' ? 'stream' : 'streamSimple'](model as never, input, options).result();
    assert.equal(result.stopReason, 'stop', result.errorMessage);
    const body = wire.requests[0]!.body;
    const all = [...(body.tools ?? []), ...body.input.flatMap((item: any) => item.tools ?? [])];
    assert.equal(all.filter(t => t.type === 'web_search').length, scenario === 'only-search' ? 1 : 0);
    if (scenario === 'unsupported') assert.ok(all.some(t => t.name === 'web_search'));
    if (scenario === 'disabled') assert.ok(!all.some(t => t.name === 'web_search'));
    assert.equal(h.activities.length, 0);
  });
}

test('searching 中断：先结算再交出终态，不回落独立搜索', { timeout: 4000 }, async () => {
  const h = harness();
  const wire = captureResponses([{ type: 'response.web_search_call.searching', item_id: 'remote' }]);
  h.binding.publish = event => { h.activities.push(event); if (event.phase === 'started') h.controller.abort(); };
  const stream = h.runtime.streamSimple(model as never, context, { ...h.options, fetch: wire.fetch });
  for await (const event of stream) if (event.type === 'error') assert.equal(h.phases.at(-1), 'settled');
  assert.equal((await stream.result()).stopReason, 'aborted');
  assert.equal(h.phases.filter(p => p === 'settled').length, 1);
  assert.equal(h.access.hasActivity, false);
  assert.equal(h.independent(), 0);
  assert.deepEqual(h.activities.at(-1), { phase: 'ended', id: h.activities[0]!.id, outcome: 'aborted' });
});

for (const status of [0, 401, 429, 408]) test(`拒绝租约或 HTTP ${status} 不重发、不切换`, async () => {
  const h = harness();
  if (!status) h.budget.lease = () => { throw new Error('预算耗尽'); };
  let requests = 0;
  const result = await h.runtime.streamSimple(model as never, context, { ...h.options, fetch: async () => {
    requests++; return Response.json({ error: { message: '拒绝' } }, { status });
  } }).result();
  assert.equal(result.stopReason, 'error');
  assert.equal(requests, status ? 1 : 0);
  assert.equal(h.access.hasActivity, false);
  assert.equal(h.independent(), 0);
});

test('实际端点不匹配时不发请求，也不调用独立搜索', () => {
  const h = harness();
  assert.throws(() => h.runtime.streamSimple({ ...model, baseUrl: 'https://other.invalid' } as never, context, {
    ...h.options, fetch: async () => assert.fail(),
  }), /不匹配/);
  assert.equal(h.access.hasActivity, false);
  assert.equal(h.independent(), 0);
});

test('结算异常向调用者传播且仍释放 pending，不再尝试其他搜索', async () => {
  const h = harness();
  const lease = h.budget.lease;
  h.budget.lease = (session, phase) => {
    const remaining = lease(session, phase);
    if (phase === 'settled') throw new Error('结算失败');
    return remaining;
  };
  const wire = captureResponses([terminal()]);
  const stream = h.runtime.streamSimple(model as never, context, { ...h.options, fetch: wire.fetch });
  await assert.rejects(stream.result(), /结算失败/);
  assert.equal(h.phases.filter(p => p === 'settled').length, 1);
  assert.equal(h.access.hasActivity, false);
  assert.equal(h.independent(), 0);
});
