import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test, { type TestContext } from 'node:test';
import {
  ASSISTANT_EVENT_REPLAY_MAX_LIMIT, AssistantEventRangeResponseSchema, AssistantSessionPageResponseSchema,
  AssistantToolExecutionDetailSchema, GLOBAL_ASSISTANT_SESSION_ID, type CoordinatorRuntimeConfig,
} from '@multivac/contracts';
import { createAssistantRequestHandler } from '../src/adapters/http/assistant-routes.js';
import { createEventStreamRequestHandler } from '../src/adapters/http/event-stream-routes.js';
import { markRemoteRequest, type DeviceScope } from '../src/adapters/http/remote-policy.js';
import { AssistantEventStream } from '../src/application/assistant-event-stream.js';
import { AssistantSessionService } from '../src/application/assistant-session-service.js';
import { AssistantTurnCommandService } from '../src/application/assistant-turn-command-service.js';
import { WorkbenchEvents } from '../src/application/workbench-events.js';
import { checkSchema } from '../src/modules/validation.js';
import { FakeCoordinatorAdapter } from '../src/runtime/executors/fake-coordinator-adapter.js';
import { SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';

const runtimeConfig: CoordinatorRuntimeConfig = { systemPrompt: '测试', authorizedContext: [],
  model: { provider: 'fake', modelId: 'base', thinkingLevel: 'off' }, retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 },
  compaction: { enabled: false, reserveTokens: 1000, keepRecentTokens: 2000 } };
const assistantSessionId = 'work';
const base = { assistantSessionId, commandId: 'turn', occurredAt: '2026-01-02T03:04:05.000Z' };
const path = '/api/sessions/work';

async function fixture(t: TestContext, onPrepare?: () => void) {
  const store = new SqliteAssistantStore(':memory:');
  const adapter = new FakeCoordinatorAdapter({ seedsHistory: () => false, promptDelayMs: 0 });
  const eventRepository = store.events;
  const service = new AssistantSessionService({ assistantSessionId, kind: 'work', adapter, runtimeConfig,
    resolveWorkingDirectory: () => ({ kind: 'session-temp', path: process.cwd() }), eventRepository,
    commandRepository: store.commands, bindingRepository: store.bindings, pageStateRepository: store.pageStates });
  const { runtimeSessionId } = await service.initialize();
  const eventStream = new AssistantEventStream();
  const commandService = new AssistantTurnCommandService({ assistantSessionId, sessionService: service, adapter,
    commandRepository: store.commands, eventStream, resolveAgentExecution: async agentId => {
      await Promise.resolve();
      onPrepare?.();
      return {
        executor: { agentId, revision: 1, name: 'PRIVATE_EXECUTOR', modelProfileId: 'target', modelName: '模型',
          provider: 'fake', modelId: 'target', thinkingLevel: 'high' },
        model: { provider: 'fake', modelId: 'target', thinkingLevel: 'high' }, instructions: 'PRIVATE_INSTRUCTIONS',
      };
    } });
  const workbenchEvents = new WorkbenchEvents();
  const stream = createEventStreamRequestHandler({ eventStream, eventRepository, workbenchEvents });
  const routes = createAssistantRequestHandler({ service, commandService, eventRepository,
    resolveSession(id) { assert.equal(id, assistantSessionId); return { service, commandService }; } });
  let allowed = true, active = true;
  const scope: DeviceScope = { current: () => active, session: id => {
    if (id === GLOBAL_ASSISTANT_SESSION_ID) return { kind: 'global' };
    if (id === 'run') return { kind: 'run', taskId: 'task', runId: 'run' };
    return id === assistantSessionId && allowed ? { kind: 'work' } : null;
  } };
  const connections = new Set<() => void>();
  const server = createServer(async (request, response) => {
    markRemoteRequest(request, scope);
    if (!await stream.handle(request, response, { scope, bind(close) { connections.add(close); return () => connections.delete(close); } }))
      await routes.handle(request, response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    stream.disconnectAll(); server.close(); server.closeAllConnections(); adapter.dispose(); store.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const request = (url: string, body?: unknown, method = body ? 'POST' : 'GET') => fetch(`http://127.0.0.1:${address.port}${url}`, {
    method, signal: AbortSignal.timeout(8000), ...(body ? { headers: { 'content-type': 'application/json', 'x-multivac-window-id': 'desktop' }, body: JSON.stringify(body) } : {}),
  });
  return { store, request, eventRepository, eventStream, workbenchEvents, runtimeSessionId, service, commandService, adapter,
    hide: () => { allowed = false; }, revoke() { active = false; for (const close of connections) close(); } };
}

test('快照、工具、补洞、回放和实时使用相同投影；跳过连续不可见页并按每帧真实归属断流', async t => {
  const { store, request, eventRepository, eventStream, runtimeSessionId, workbenchEvents, hide, revoke, service } = await fixture(t);
  const { event } = store.commands.createAccepted({ assistantSessionId, runtimeSessionId, commandId: 'turn', kind: 'send', payloadFingerprint: 'turn' });
  assert.ok(event);
  for (let i = 0; i < 2 * ASSISTANT_EVENT_REPLAY_MAX_LIMIT; i++) {
    eventRepository.append({ ...base, type: 'assistant.thinking.delta', sourceKey: `thinking-${i}`,
      data: { messageId: 'message', runtimeSessionId, delta: 'PRIVATE_THINKING', deltaTruncated: false } });
  }
  eventRepository.append({ ...base, sourceKey: 'terminal', type: 'assistant.tool.started',
    data: { toolCallId: 'terminal', toolName: 'read_terminal_screen', inputText: 'PRIVATE_TERMINAL', inputTruncated: false } });
  const tool = { toolCallId: 'tool', toolName: 'read' };
  const start = eventRepository.append({ ...base, sourceKey: 'start', type: 'assistant.tool.started',
    data: { ...tool, inputText: 'path: PRIVATE_INPUT', inputTruncated: false } });
  assert.ok(start);
  eventRepository.append({ ...base, sourceKey: 'end', type: 'assistant.tool.ended',
    data: { ...tool, isError: false, result: { summary: 'PRIVATE_RESULT', refs: [] } } });
  const data = { runtimeSessionId, messageId: 'message', delta: 'VISIBLE' };
  const last = eventRepository.append({ ...base, sourceKey: 'delta', type: 'assistant.message.delta', data });
  assert.ok(last);
  assert.match(JSON.stringify(await service.getToolExecution('tool')), /PRIVATE_INPUT/u);
  const range = `${path}/events?after=${event.cursor}&until=${last.cursor}`;
  const page = await (await request(`${range}&limit=1`)).json();
  assert.ok(checkSchema(AssistantEventRangeResponseSchema, page));
  assert.equal(page.events[0]?.cursor, start.cursor);
  assert.equal(page.hasMore, true);
  const history = await (await request(range)).json();
  assert.ok(checkSchema(AssistantEventRangeResponseSchema, history));
  assert.equal(history.events.length, 3);
  const snapshot = await (await request(`${path}/session`)).json();
  assert.ok(checkSchema(AssistantSessionPageResponseSchema, snapshot));
  assert.equal(snapshot.streamingMessages?.[0]?.text, 'VISIBLE');
  const tools = await (await request(`${path}/tools`)).json();
  const detail = await (await request(`${path}/tools/tool`)).json();
  assert.ok(checkSchema(AssistantToolExecutionDetailSchema, detail));
  assert.equal(detail.inputText, '');
  assert.equal((await request(`${path}/tools/terminal`)).status, 404);
  assert.doesNotMatch(JSON.stringify([history, snapshot, tools, detail]), /PRIVATE_|read_terminal_screen/u);
  assert.equal((await request('/api/events?after=999999')).status, 409);
  assert.equal((await request(`${path}/events?after=999999&until=1000000`)).status, 409);
  const response = await request('/api/events?after=0&windowId=desktop');
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let frames = '';
  async function until(marker: string) {
    while (!frames.includes(marker)) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      frames += decoder.decode(value, { stream: true });
    }
  }
  await until('VISIBLE');
  assert.equal(workbenchEvents.hasWindow('desktop'), false);
  for (const event of history.events) assert.ok(frames.includes(JSON.stringify(event)));
  workbenchEvents.publish({ type: 'model-selection.changed', sessionId: 'PRIVATE_SESSION' });
  workbenchEvents.publish({ type: 'daily.changed' }, { targetWindowId: 'desktop' });
  workbenchEvents.publish({ type: 'model-selection.changed', sessionId: GLOBAL_ASSISTANT_SESSION_ID });
  eventStream.publish({ ...start, cursor: '2000', eventId: 'live-tool' });
  await until('live-tool');
  hide();
  eventStream.publish({ ...base, cursor: '2001', eventId: 'late', type: 'assistant.message.delta', data: { ...data, delta: 'PRIVATE_LATE' } });
  workbenchEvents.publish({ type: 'coordinator-project.changed' });
  await until('coordinator-project.changed');
  assert.match(frames, /"windowId":null/u);
  assert.match(frames, /"model-selection.changed","seq":2/u);
  assert.doesNotMatch(frames, /PRIVATE_|daily.changed|read_terminal_screen/u);
  assert.equal((await request(`${path}/session`)).status, 404);
  revoke();
  assert.equal(eventStream.listenerCount(), 0);
  assert.equal(workbenchEvents.listenerCount(), 0);
  assert.equal((await request(`${path}/session`)).status, 401);
});

test('设备保护桌面草稿版本，核对原智能体、路径和来源；Run 不得操作', async t => {
  const { request, service, commandService, adapter } = await fixture(t);
  const draft = await service.putPageState({ ...await service.getPageState(), draft: 'PRIVATE_DRAFT', agentId: 'reviewer',
    quote: { sourceKind: 'file', sourceFile: { root: '/PRIVATE_ROOT', path: 'file' }, sourceSessionId: 'work', text: 'PRIVATE_QUOTE' } });
  const draftPath = `${path}/page-state`;
  const blocked = await request(draftPath);
  assert.equal(blocked.status, 409);
  const problem = await blocked.text();
  assert.match(problem, /电脑/u);
  assert.doesNotMatch(problem, /PRIVATE_/u);
  assert.equal((await request(draftPath, { ...draft, draft: '', quote: null }, 'PUT')).status, 409);
  assert.deepEqual(await service.getPageState(), draft);
  const safe = await service.putPageState({ ...draft, draft: '', quote: null });
  assert.equal((await request(draftPath)).status, 200);
  assert.equal((await request(draftPath, { ...safe, agentId: null }, 'PUT')).status, 403);
  assert.equal((await request(draftPath, { ...safe, draft: 'safe' }, 'PUT')).status, 200);
  const send = { commandId: 'send', assistantSessionId, agentId: 'reviewer', text: '消息', contextRefs: [] };
  for (const invalid of [{ agentId: 'other' }, { assistantSessionId: 'other' }, { streamingBehavior: 'steer' },
    { streamingBehavior: 'followUp' }, { contextRefs: [{ kind: 'task', taskId: 'task' }] }, { quote: draft.quote },
    { quote: { sourceRuntimeEntryId: 'made-up', sourceRuntimeSessionId: 'other', sourceRole: 'assistant', text: '伪造' } },
    { view: { panel: 'workspace', narrow: false, workspace: null, management: null } }]) {
    assert.equal((await request(`${path}/turns`, { ...send, ...invalid })).status, 403);
  }
  assert.equal(commandService.get('send').status, 'unknown');
  assert.equal((await request('/api/sessions/run/turns', { ...send, assistantSessionId: 'run' })).status, 403);
  assert.equal((await request('/api/sessions/run/page-state')).status, 403);
  adapter.armPromptCompletionBarrier();
  const sending = request(`${path}/turns`, send);
  try {
    await Promise.race([adapter.waitForPromptCompletionBarrierEntry(), sending.then(async response => assert.fail(await response.text()))]);
    assert.equal(commandService.currentPromptIsLocal(), false);
    assert.equal(commandService.currentPromptAllowsTerminalAccess(), false);
    assert.equal(commandService.currentPromptWindowId(), null);
  } finally { adapter.releasePromptCompletionBarrier(); }
  const accepted = await sending;
  assert.ok(accepted.ok);
  assert.equal(commandService.get('send').receipt?.executor?.agentId, 'reviewer');
  assert.doesNotMatch(await (await request(`${path}/commands/send`)).text(), /PRIVATE_/u);
  assert.equal((await request(`${path}/turns/current/cancel`, { commandId: 'cancel', assistantSessionId: 'other' })).status, 403);
});

test('设备可按会话停止电脑发起的运行，不要求同窗口', async t => {
  const { request, commandService, adapter } = await fixture(t);
  adapter.armPromptCompletionBarrier();
  const running = commandService.send({ commandId: 'desktop', text: '来自电脑', assistantSessionId, contextRefs: [] },
    { directUser: true, windowId: 'desktop', localPrompt: true });
  try {
    await adapter.waitForPromptCompletionBarrierEntry();
    assert.equal(commandService.currentPromptIsLocal(), true);
    const stopped = await request(`${path}/turns/current/cancel`, { commandId: 'cancel', assistantSessionId });
    assert.equal(stopped.status, 200);
    assert.equal(commandService.get('cancel').receipt?.terminalOutcome, 'accepted');
  } finally { adapter.releasePromptCompletionBarrier(); }
  assert.equal((await running).terminalOutcome, 'cancelled');
});

test('设备在执行配置准备期间撤销时，尚未受理的命令不写入账本', async t => {
  const f = await fixture(t, () => f.revoke());
  await f.service.putPageState({ ...await f.service.getPageState(), agentId: 'reviewer' });
  const response = await f.request(`${path}/turns`, {
    commandId: 'late-send', assistantSessionId, agentId: 'reviewer', text: '消息', contextRefs: [],
  });
  assert.equal(response.status, 401);
  assert.equal(f.commandService.get('late-send').status, 'unknown');
});
