import assert from 'node:assert/strict';
import test from 'node:test';
import { AssistantEventProjector } from '../src/application/assistant-event-projector.js';
import { AssistantEventStream } from '../src/application/assistant-event-stream.js';
import type { SearchActivity } from '../src/modules/web/native-search.js';
import { FakeCoordinatorAdapter } from '../src/runtime/executors/fake-coordinator-adapter.js';
import { PiCoordinatorEventMapper } from '../src/runtime/executors/pi-event-mapper.js';
import { responsesNativeSearch, type SearchStop } from '../src/runtime/executors/responses-native-search.js';
import { SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';
import { citation, citedItem, completedItems, hostedUsage, searchItem, terminal } from './fixtures/responses-stream.js';

function collect(events: unknown[], reason: SearchStop = 'stop', limit = 65536) {
  const activities: SearchActivity[] = [];
  const request = responsesNativeSearch('native-web:local', event => activities.push(event));
  events.forEach(request.observe);
  const bytes = request.finish(reason, limit);
  request.finish('aborted', 0);
  const end = activities.at(-1);
  const result = end?.phase === 'ended' && end.outcome === 'completed' ? end.result : undefined;
  assert.equal(bytes, result ? Buffer.byteLength(JSON.stringify(result.nativeSearch)) : 0);
  return { activities, result, bytes };
}
const annotation = { type: 'response.output_text.annotation.added', annotation: citation };
const progress = { type: 'response.web_search_call.searching', output_index: 0, item_id: searchItem.id };

test('重复与乱序帧、多个调用、末帧补充与混合工具只产生一份公开证据', () => {
  const second = { ...searchItem, id: 'second', action: { queries: ['更多', '受控检索'], sources: ['敏感来源'] } };
  const items = [searchItem, second, citedItem];
  const { activities, result } = collect([annotation, ...completedItems(items), progress, terminal('response.completed', { usage: hostedUsage }, items)], 'toolUse');
  assert.equal(activities.length, 2);
  assert.deepEqual(result?.nativeSearch, { queries: ['受控检索', '更多'], citations: [{ url: citation.url, title: citation.title }], truncated: false, usage: hostedUsage.server_tool_use });
  assert.doesNotMatch(JSON.stringify(activities), /敏感来源|output_index|second|input_tokens/u);
});

test('仅末帧、仅引用、无证据、失败项或无终态时不虚报', () => {
  assert.equal(collect([terminal()]).activities.length, 0);
  assert.equal(collect([terminal('response.completed', {}, [citedItem])]).result?.summary, '模型返回的网页引用');
  assert.deepEqual(collect([terminal('response.completed', {}, [{ ...searchItem, action: {} }])]).result?.nativeSearch?.queries, []);
  assert.equal(collect([terminal('response.completed', {}, [{ ...searchItem, status: 'failed' }])]).result, undefined);
  for (const reason of ['stop', 'aborted', 'error', 'exception'] as const) assert.equal(collect([progress], reason).result, undefined);
  for (const url of ['file:///private', 'https://user:p@example.org', 'http://127.1', 'https://x.internal']) {
    assert.equal(collect([{ ...annotation, annotation: { ...citation, url } }, terminal()]).activities.length, 0);
  }
});

test('超长 URL 不截成链接，查询、标题、使用量和证据总字节逐项限制', () => {
  const events = Array.from({ length: 22 }, (_, n) => ({ ...annotation, annotation: { ...citation,
    url: `https://example.com/${n}/${'a'.repeat(n === 0 ? 2100 : 1000)}`, title: '题'.repeat(300) } }));
  const { bytes, result } = collect([...events, terminal('response.completed', { usage: { server_tool_use: { tool_search: -1, tool_fetch: 1.5 } } },
    [{ ...searchItem, action: { queries: Array.from({ length: 10 }, (_, i) => `${i}${'查'.repeat(300)}`) } }])]);
  const evidence = result!.nativeSearch!;
  assert.equal(evidence.usage, undefined); assert.ok(evidence.truncated && bytes <= 16384);
  assert.equal(evidence.queries.length, 8); assert.equal(evidence.queries[0]!.length, 256);
  assert.equal(evidence.citations[0]!.title!.length, 200);
  assert.ok(evidence.citations.every(c => !c.url.includes('/0/')));
  assert.ok(collect([annotation, terminal()], 'stop', 64).bytes <= 64);
});

test('与 Pi 共用序列，SQLite 轨迹与实时事件一致，普通工具不能伪造搜索证据', () => {
  const store = new SqliteAssistantStore(':memory:');
  const adapter = new FakeCoordinatorAdapter();
  try {
    const ids = { assistantSessionId: 'work', runtimeSessionId: 'pi' };
    store.bindings.insertIfAbsent({ ...ids, harness: 'pi', runtimeSessionRef: '/session', updatedAt: new Date().toISOString() });
    const stream = new AssistantEventStream(), live: unknown[] = [];
    stream.subscribe(event => live.push(event));
    const projector = new AssistantEventProjector({ adapter, assistantSessionId: ids.assistantSessionId, currentPromptCommandId: () => null, eventRepository: store.events, eventStream: stream });
    const mapper = new PiCoordinatorEventMapper({ ...ids, sourceInstanceId: 'source', internalToolNames: ['web_search'] });
    mapper.map({ type: 'turn_start' });
    const { activities, result } = collect([annotation, terminal()]);
    for (const [index, activity] of activities.entries()) {
      const event = mapper.mapSearchActivity(activity);
      assert.equal(event.sequence, index + 2);
      projector.project(event);
    }
    assert.deepEqual(store.events.listAfter('0'), live);
    assert.deepEqual(store.events.toolExecutionProjections('work', 10)[0]!.result, result);
    const fake = mapper.map({ type: 'tool_execution_end', toolName: 'web_search', toolCallId: 'fake', result: { details: result }, isError: false, args: {} });
    assert.ok(fake && !('result' in fake));
  } finally { adapter.dispose(); store.close(); }
});
