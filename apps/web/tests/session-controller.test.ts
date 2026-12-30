import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  AssistantCommandReceipt, AssistantPageState, AssistantPublicEvent, AssistantSessionPageResponse,
} from '@multivac/contracts';
import { AssistantApiError } from '../src/data/assistant-api.js';
import type { SessionFeedHandlers } from '../src/features/events/event-router.js';
import { AssistantSessionController, type SessionApi } from '../src/features/assistant/session-controller.js';
import { SessionPersistence, type KeyValueStorage } from '../src/features/assistant/session-persistence.js';
import { echoOccurrences, messagesWithEcho, type LocalEcho } from '../src/features/assistant/local-echo.js';
import { deriveSessionView } from '../src/features/assistant/session-view.js';

/** 会话控制器在 node 中运行：服务端、事件流、浏览器存储与计时器都替换为内存实现。 */

class MemoryStorage implements KeyValueStorage {
  readonly values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
}

function page(eventCursor = '1', messages: AssistantSessionPageResponse['messages'] = []): AssistantSessionPageResponse {
  return { assistantSessionId: 'session', runtimeSessionId: 'pi', messages, hasMore: false, nextBefore: null, cursor: 'c', eventCursor };
}

function receipt(commandId: string, status: AssistantCommandReceipt['status'], terminalOutcome: AssistantCommandReceipt['terminalOutcome'] = null): AssistantCommandReceipt {
  return {
    commandId, assistantSessionId: 'session', kind: 'send', status, terminalOutcome, error: null,
    runtimeSessionId: null, runtimeEntryId: null, runtimeTurnRef: null, createdAt: '2026-10-18T00:00:00.000Z', updatedAt: '2026-10-18T00:00:00.000Z',
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
  return { promise, resolve, reject };
}

/** 等待控制器内的异步步骤与（立即触发的）计时器全部推进。 */
async function settle(rounds = 30): Promise<void> {
  for (let index = 0; index < rounds; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

function harness(api: Partial<SessionApi> = {}, options: { eventCursor?: string } = {}) {
  let remote: AssistantPageState = { draft: '', anchorEntryId: null, anchorOffsetPx: 0, quote: null, revision: 1 };
  const feeds: Array<{ handlers: SessionFeedHandlers; ready: number[]; closed: boolean }> = [];
  const sent: Parameters<SessionApi['send']>[0][] = [];
  let clock = 0;
  let ids = 0;
  const defaults: SessionApi = {
    getPageState: async () => remote,
    putPageState: async (_session, state) => { remote = { ...remote, ...state, quote: state.quote ?? null, revision: remote.revision + 1 }; return remote; },
    getPage: async () => page(options.eventCursor),
    listAuthorizations: async () => ({ sessionId: 'session', requests: [] }),
    decideAuthorization: async () => { throw new Error('未使用'); },
    getCommand: async (_session, commandId) => ({ commandId, status: 'unknown', receipt: null }),
    send: async (command) => receipt(command.commandId, 'terminal', 'succeeded'),
    cancel: async (command) => receipt(command.commandId, 'terminal', 'accepted'),
  };
  const merged: SessionApi = { ...defaults, ...api };
  const controller = new AssistantSessionController({
    sessionId: 'session',
    api: { ...merged, send: (command) => { sent.push(command); return merged.send(command); } },
    events: {
      open: (_session, handlers) => {
        const feed = { handlers, ready: [] as number[], closed: false };
        feeds.push(feed);
        return { ready: (cursor: number) => { feed.ready.push(cursor); }, close: () => { feed.closed = true; } } as never;
      },
    },
    persistence: new SessionPersistence('session', new MemoryStorage(), new MemoryStorage()),
    // 计时器立即触发，并按等待时长推进时钟：对账超时等规则不需要真实等待。
    timers: {
      setTimeout: (callback, delay) => setTimeout(() => { clock += delay; callback(); }, 0) as unknown as number,
      clearTimeout: (handle) => clearTimeout(handle as never),
    },
    clock: () => clock,
    createCommandId: () => `command-${++ids}`,
  });
  controller.model = { available: true, busy: false, loaded: true };
  return { controller, feeds, sent, remote: () => remote };
}

async function ready(controller: AssistantSessionController): Promise<void> {
  controller.start();
  await settle();
  assert.equal(controller.getState().status, 'ready');
}

function delta(cursor: string, commandId: string | null, text: string): AssistantPublicEvent {
  return {
    cursor, eventId: `event-${cursor}`, assistantSessionId: 'session', commandId, occurredAt: '2026-10-18T00:00:00.000Z',
    type: 'assistant.message.delta', data: { runtimeSessionId: 'pi', messageId: 'reply', delta: text },
  } as AssistantPublicEvent;
}

test('恢复同一阅读锚点时忽略半像素舍入，滚动或切换消息仍更新位置', async () => {
  const { controller, remote } = harness();
  await ready(controller);
  controller.setReadingAnchor('entry-1', -43);
  await settle();
  const before = remote();
  assert.equal(before.anchorEntryId, 'entry-1');
  controller.setReadingAnchor('entry-1', -43.5);
  controller.setReadingAnchor('entry-1', -42.5);
  await settle();
  assert.deepEqual(remote(), before);
  controller.setReadingAnchor('entry-1', -44);
  await settle();
  assert.equal(remote().anchorOffsetPx, -44);
  controller.setReadingAnchor('entry-2', -44);
  await settle();
  assert.equal(remote().anchorEntryId, 'entry-2');
});

test('成功回执清除已发送的草稿，并把清稿保存到服务端', async () => {
  const { controller, remote } = harness();
  await ready(controller);
  controller.updateDraft('你好');
  await controller.submitDraft();
  await settle();
  const state = controller.getState();
  assert.equal(state.page.draft, '');
  assert.equal(state.pendingCommand, null);
  assert.equal(state.runFeedback.phase, 'succeeded');
  assert.equal(remote().draft, '');
});

test('发送后继续编辑：迟到的成功回执不清除新输入', async () => {
  const response = deferred<AssistantCommandReceipt>();
  const { controller } = harness({ send: () => response.promise });
  await ready(controller);
  controller.updateDraft('第一句');
  const submitting = controller.submitDraft();
  controller.updateDraft('第一句，再补充');
  response.resolve(receipt('command-1', 'terminal', 'succeeded'));
  await submitting;
  await settle();
  assert.equal(controller.getState().page.draft, '第一句，再补充');
  assert.equal(controller.getState().pendingCommand, null);
});

test('运行中回执即清除同版本草稿；命令终结后结算', async () => {
  let reconciled = false;
  const { controller } = harness({
    send: async (command) => receipt(command.commandId, 'running'),
    getCommand: async (_session, commandId) => {
      reconciled = true;
      return { commandId, status: 'terminal', receipt: receipt(commandId, 'terminal', 'succeeded') };
    },
  });
  await ready(controller);
  controller.updateDraft('处理一下');
  await controller.submitDraft();
  await settle();
  assert.equal(reconciled, true);
  assert.equal(controller.getState().page.draft, '');
  assert.equal(controller.getState().activePrompt, null);
  assert.equal(controller.getState().runFeedback.phase, 'succeeded');
});

test('网络失败后结果未知：保留原命令与快照，重试沿用同一 commandId', async () => {
  let attempts = 0;
  const { controller, sent } = harness({
    send: async (command) => {
      attempts += 1;
      if (attempts === 1) throw new TypeError('network');
      return receipt(command.commandId, 'terminal', 'succeeded');
    },
  });
  await ready(controller);
  controller.updateDraft('原问题');
  await controller.submitDraft();
  await settle();
  const unknown = controller.getState();
  assert.equal(unknown.pendingCommand?.unknown, true);
  assert.equal(unknown.page.draft, '原问题');
  assert.equal(unknown.sendError, '发送结果未知，可按原命令重试。');
  assert.equal(deriveSessionView(unknown, controller.model, { ids: () => [], ready: true }).canRetryUnknown, true);

  await controller.submitDraft();
  await settle();
  assert.deepEqual(sent.map((command) => [command.commandId, command.text]), [['command-1', '原问题'], ['command-1', '原问题']]);
  assert.equal(controller.getState().pendingCommand, null);
});

test('显式重试保持原始命令与正文，重新采集当前窗口视图', async () => {
  let first = true;
  const { controller, sent } = harness({
    send: async command => {
      if (first) { first = false; throw new TypeError('network'); }
      return receipt(command.commandId, 'terminal', 'succeeded');
    },
  });
  await ready(controller);
  const view = { panel: 'home' as const, narrow: false, timeZone: 'Asia/Shanghai',
    workspace: { workspaceId: 'default', scene: null }, management: null };
  controller.updateDraft('重试同一条提问');
  await controller.submitDraft({ view });
  await settle();
  assert.equal(controller.getState().pendingCommand?.unknown, true);
  const current = { ...view, narrow: true };
  await controller.retryUnknownSubmission(current);
  await settle();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0]!.view, view);
  assert.deepEqual(sent[1], { ...sent[0], view: current });
  assert.equal(controller.getState().pendingCommand, null);
});

test('智能体发送结果未知：普通发送只核对，显式重试使用原快照并保留新草稿', async () => {
  let attempts = 0;
  const { controller, sent } = harness({
    send: async (command) => {
      if (++attempts === 1) throw new TypeError('network');
      return receipt(command.commandId, 'terminal', 'succeeded');
    },
  });
  await ready(controller);
  controller.setAgentId('reviewer');
  controller.updateDraft('原问题');
  controller.setQuote({ sourceKind: 'file', quoteKind: 'source', sourceSessionId: 'session', sourceFile: { root: '/work', path: 'a.ts' }, text: '' });
  let images = ['image-a'];
  controller.imageDraft = { ids: () => images, ready: true, clear: ids => { images = images.filter(id => !ids.includes(id)); }, restore: async () => {} };
  await controller.submitDraft();
  assert.equal(controller.getState().pendingCommand?.unknown, true);

  controller.updateDraft('下一条消息');
  controller.setAgentId('general');
  controller.setQuote(null);
  images = ['image-b'];
  await controller.submitDraft();
  assert.equal(sent.length, 1);

  await controller.retryUnknownSubmission();
  await settle();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], sent[0]);
  const state = controller.getState();
  assert.equal(state.pendingCommand, null);
  assert.equal(state.page.draft, '下一条消息');
  assert.equal(state.page.agentId, 'general');
  assert.equal(state.page.quote, null);
  assert.deepEqual(images, ['image-b']);
  await controller.submitDraft();
  assert.equal(sent[2]?.text, '下一条消息');
  assert.equal(sent[2]?.agentId, 'general');
  assert.notEqual(sent[2]?.commandId, sent[0]?.commandId);
  controller.dispose();
});

test('智能体命令已确认受理后，即使结果核对失败也不再次发送', async () => {
  const response = deferred<AssistantCommandReceipt>();
  const { controller, sent, feeds } = harness({ send: () => response.promise });
  await ready(controller);
  controller.setAgentId('reviewer');
  controller.updateDraft('原问题');
  const submitting = controller.submitDraft();
  feeds[0]!.handlers.deliver({ cursor: '2', eventId: 'handed', assistantSessionId: 'session', commandId: 'command-1', occurredAt: '2026-10-18T00:00:00.000Z', type: 'assistant.command.handed_to_pi', data: { dispatchMode: 'prompt' } } as AssistantPublicEvent);
  response.reject(new TypeError('network'));
  await submitting;
  assert.equal(controller.getState().pendingCommand?.confirmed, true);
  assert.equal(controller.getState().pendingCommand?.unknown, true);
  await controller.retryUnknownSubmission();
  assert.equal(sent.length, 1);
  controller.dispose();
});

test('回执查询挂起时超时解锁，用户可重新核对已受理的原命令', { timeout: 1_000 }, async () => {
  const response = deferred<AssistantCommandReceipt>();
  const queries: string[] = [];
  let aborted = 0;
  let receiptAvailable = false;
  const { controller, sent, feeds } = harness({
    send: () => response.promise,
    getCommand: async (_session, commandId, signal) => {
      queries.push(commandId);
      if (receiptAvailable) return { commandId, status: 'terminal', receipt: receipt(commandId, 'terminal', 'succeeded') };
      return new Promise((_, reject) => signal?.addEventListener('abort', () => {
        aborted += 1;
        reject(signal.reason);
      }, { once: true }));
    },
  });
  await ready(controller);
  controller.setAgentId('reviewer');
  controller.updateDraft('原问题');
  const submitting = controller.submitDraft();
  feeds[0]!.handlers.deliver({ cursor: '2', eventId: 'handed', assistantSessionId: 'session', commandId: 'command-1', occurredAt: '2026-10-18T00:00:00.000Z', type: 'assistant.command.handed_to_pi', data: { dispatchMode: 'prompt' } } as AssistantPublicEvent);
  response.reject(new TypeError('network'));
  await submitting;

  const state = controller.getState();
  const view = deriveSessionView(state, controller.model, { ids: () => [], ready: true });
  assert.ok(aborted > 1);
  assert.equal(aborted, queries.length);
  assert.equal(state.submitting, false);
  assert.deepEqual(view.pendingSubmission, { commandId: 'command-1', agentId: 'reviewer', unknown: true, confirmed: true, checking: false });

  receiptAvailable = true;
  await controller.checkPendingSubmission();
  assert.deepEqual(new Set(queries), new Set(['command-1']));
  assert.equal(sent.length, 1);
  assert.equal(controller.getState().pendingCommand, null);
  controller.dispose();
});

test('服务端明确拒绝：输入保留，说明拒绝原因，状态条显示失败', async () => {
  const { controller } = harness({
    send: async () => { throw new AssistantApiError('INVALID_REQUEST', '当前模型不可用。', 422); },
  });
  await ready(controller);
  controller.updateDraft('还在吗');
  await controller.submitDraft();
  await settle();
  const state = controller.getState();
  assert.equal(state.page.draft, '还在吗');
  assert.equal(state.pendingCommand, null);
  assert.equal(state.sendError, '当前模型不可用。');
  assert.equal(state.runFeedback.phase, 'failed');
});

test('事项图片能力拒绝保留正文、引用和已有贴图，发送只包含引用 ID', { timeout: 5_000 }, async () => {
  const message = '当前模型不支持图片输入或能力未确定，请核对模型配置；图片未发送。';
  const { controller, sent } = harness({ send: async () => { throw new AssistantApiError('INVALID_REQUEST', message, 400); } });
  try {
    await ready(controller);
    let images = ['manual'];
    controller.imageDraft = { ids: () => images, ready: true, clear: () => { images = []; }, restore: async ids => { images = [...ids]; } };
    const dailyItems = [{ id: 'issue', title: '任务截图' }];
    controller.setDailyItems(dailyItems, '核对截图');
    await controller.submitDraft();
    const state = controller.getState();
    assert.equal(state.sendError, message);
    assert.equal(state.page.draft, '核对截图');
    assert.deepEqual(state.page.dailyItems, dailyItems);
    assert.deepEqual(images, ['manual']);
    assert.deepEqual(sent[0]?.contextRefs, [{ kind: 'daily-items', itemIds: ['issue'] }]);
    assert.deepEqual(sent[0]?.imageIds, ['manual']);
  } finally { controller.dispose(); }
});

for (const behavior of ['steer', 'followUp'] as const) test(`运行中 ${behavior} 遇到无回执的 400 时保留正文、事项引用和贴图`, async () => {
  const opening = deferred<AssistantCommandReceipt>();
  const error = '当前模型不支持图片输入或能力未确定，请核对模型配置；图片未发送。';
  let rejected = true;
  const { controller, feeds, remote, sent } = harness({
    send: async (command) => {
      if (!command.streamingBehavior) return opening.promise;
      if (rejected) throw new AssistantApiError('INVALID_REQUEST', error, 400);
      return receipt(command.commandId, 'terminal', 'accepted');
    },
  });
  await ready(controller);
  controller.setAgentId('reviewer');
  controller.updateDraft('开始');
  const running = controller.submitDraft();
  try {
    feeds[0]!.handlers.deliver({ cursor: '2', eventId: 'processing', assistantSessionId: 'session', commandId: 'command-1', occurredAt: '2026-10-18T00:00:00.000Z', type: 'assistant.run.processing', data: {} });
    assert.ok(controller.getState().activePrompt);
    let images = ['manual'];
    controller.imageDraft = { ids: () => images, ready: true, clear: () => { images = []; }, restore: async ids => { images = [...ids]; } };
    const dailyItems = [{ id: 'issue', title: '任务截图' }];
    controller.setDailyItems(dailyItems, ' 核对截图 ');
    const send = () => {
      if (behavior === 'steer') return controller.steerDraft();
      controller.selectStreamingBehavior(behavior);
      return controller.submitDraft();
    };
    await send();
    await settle();
    const state = controller.getState();
    assert.equal(sent[1]?.streamingBehavior, behavior);
    assert.deepEqual(sent[1]?.contextRefs, [{ kind: 'daily-items', itemIds: ['issue'] }]);
    assert.deepEqual(sent[1]?.imageIds, ['manual']);
    assert.equal(state.sendError, error);
    assert.equal(state.pendingCommand, null);
    assert.equal(state.page.draft, ' 核对截图 ');
    assert.deepEqual(state.page.dailyItems, dailyItems);
    assert.deepEqual(images, ['manual']);
    assert.equal(remote().draft, ' 核对截图 ');
    assert.deepEqual(remote().dailyItems, dailyItems);

    if (behavior === 'steer') {
      rejected = false;
      await send();
      assert.equal(controller.getState().page.draft, '');
      assert.equal(controller.getState().page.dailyItems, null);
      assert.deepEqual(images, []);
      assert.equal(remote().draft, '');
      assert.equal(remote().agentId, 'reviewer');
    }
  } finally {
    opening.resolve(receipt('command-1', 'terminal', 'succeeded'));
    await running;
    controller.dispose();
  }
});

const sentSteerItem = { id: 'old-item', title: '已发事项' };
const newSteerItem = { id: 'new-item', title: '新增事项' };
const editedSteerItem = { ...sentSteerItem, title: '修改后的事项' };

for (const scenario of [
  { name: '只改正文', draft: '接着问', remainingDraft: '接着问' },
  { name: '追加贴图', images: ['old-image', 'new-image'], remainingImages: ['new-image'] },
  { name: '追加事项引用', items: [sentSteerItem, newSteerItem], remainingItems: [newSteerItem] },
  { name: '修改事项引用', items: [editedSteerItem], remainingItems: [editedSteerItem] },
  { name: '不编辑', remainingDraft: '' },
]) test(`steer 成功按发送快照清理草稿：在途${scenario.name}`, async () => {
  const opening = deferred<AssistantCommandReceipt>();
  const steer = deferred<AssistantCommandReceipt>();
  const { controller, feeds, remote, sent } = harness({ send: command => command.streamingBehavior === 'steer' ? steer.promise : opening.promise });
  await ready(controller);
  controller.updateDraft('开始');
  const running = controller.submitDraft();
  try {
    feeds[0]!.handlers.deliver({ cursor: '2', eventId: 'processing', assistantSessionId: 'session', commandId: 'command-1', occurredAt: '2026-10-18T00:00:00.000Z', type: 'assistant.run.processing', data: {} });
    let images = ['old-image'];
    controller.imageDraft = { ids: () => images, ready: true, clear: ids => { images = images.filter(id => !ids.includes(id)); }, restore: async () => {} };
    controller.setDailyItems([sentSteerItem], '立即补充');
    const steering = controller.steerDraft();
    assert.deepEqual(sent[1]?.contextRefs, [{ kind: 'daily-items', itemIds: [sentSteerItem.id] }]);
    assert.deepEqual(sent[1]?.imageIds, ['old-image']);
    if (scenario.draft) controller.updateDraft(scenario.draft);
    if (scenario.items) controller.setDailyItems(scenario.items);
    if (scenario.images) {
      images = scenario.images;
      controller.imageDraftChanged();
    }
    steer.resolve(receipt('command-2', 'terminal', 'accepted'));
    await steering;

    const remainingDraft = scenario.remainingDraft ?? '';
    const remainingItems = scenario.remainingItems ?? null;
    const draft = controller.getState().page;
    assert.deepEqual({ text: draft.draft, items: draft.dailyItems, images }, { text: remainingDraft, items: remainingItems, images: scenario.remainingImages ?? [] });
    assert.equal(remote().draft, remainingDraft);
    assert.deepEqual(remote().dailyItems, remainingItems);
  } finally {
    opening.resolve(receipt('command-1', 'terminal', 'succeeded'));
    await running;
    controller.dispose();
  }
});

test('历史补回事项图片时替换本地回显，不覆盖另一次贴图', { timeout: 5_000 }, () => {
  const dailyItems = [{ id: 'issue', title: '任务截图' }];
  const row = (id: string, imageIds: string[]): AssistantSessionPageResponse['messages'][number] => ({
    id, runtimeEntryId: id, runtimeSessionId: 'pi', text: '核对截图', role: 'user', dailyItems, imageIds,
    createdAt: '2026-10-18T00:00:00.000Z',
  });
  const content = { text: '核对截图', quote: null, dailyItems, imageIds: ['manual'], contextRefs: [{ kind: 'daily-items' as const, itemIds: ['issue'] }] };
  const previous = row('previous', ['manual', 'old-daily']);
  const echo: LocalEcho = { ...content, commandId: 'command-1', generation: 1, createdAt: previous.createdAt, baseline: echoOccurrences([previous], content) };
  assert.equal(messagesWithEcho([previous, row('other', ['different', 'daily'])], echo).echoId, 'pending:command-1');
  assert.equal(messagesWithEcho([previous, row('sent', ['manual', 'daily'])], echo).echoId, null);
});

test('事件按游标去重：快照已包含的事件被忽略，之后的按序应用', async () => {
  const { controller, feeds } = harness({}, { eventCursor: '5' });
  await ready(controller);
  assert.deepEqual(feeds[0]!.ready, [5]);
  feeds[0]!.handlers.deliver(delta('4', null, '旧'));
  assert.equal(controller.getState().history.messages.length, 0);
  feeds[0]!.handlers.deliver(delta('6', null, '新'));
  assert.equal(controller.getState().history.messages.length, 1);
  feeds[0]!.handlers.deliver(delta('6', null, '重复'));
  assert.equal(controller.getState().history.messages[0]!.text, '新');
});

test('事件流过期后重读现场与历史，并按已消费的较高水位重新衔接', async () => {
  let pageReads = 0;
  const { controller, feeds } = harness({ getPage: async () => page(String(3 + pageReads++)) });
  await ready(controller);
  feeds[0]!.handlers.deliver(delta('9', null, '在途'));
  feeds[0]!.handlers.expired();
  await settle();
  assert.deepEqual(feeds[0]!.ready, [3, 9]);
  assert.equal(controller.getState().sendError, '');
});

test('重复挂载只保留一条事件接入，卸载后到达的事件不再处理', async () => {
  const { controller, feeds } = harness();
  controller.start();
  controller.dispose();
  await ready(controller);
  assert.equal(feeds.length, 2);
  assert.equal(feeds[0]!.closed, true);
  assert.equal(feeds[1]!.closed, false);
  controller.dispose();
  feeds[1]!.handlers.deliver(delta('2', null, '卸载后'));
  assert.equal(controller.getState().history.messages.length, 0);
});

test('文件来源保留正文并保存草稿，未知发送沿用原来源快照且不清除新引用', async () => {
  const source = { sourceKind: 'file' as const, quoteKind: 'source' as const, sourceSessionId: 'session', sourceFile: { root: '/work', path: 'a.bin' }, text: '' as const };
  let attempts = 0;
  const { controller, remote, sent } = harness({ send: async command => {
    if (++attempts === 1) throw new TypeError('network');
    return receipt(command.commandId, 'terminal', 'succeeded');
  } });
  await ready(controller);
  let images = ['image-a'];
  controller.imageDraft = { ids: () => images, ready: true, clear: ids => { images = images.filter(id => !ids.includes(id)); }, restore: async ids => { images = [...new Set([...images, ...ids])]; } };
  controller.updateDraft('保留正文'); controller.setQuote(source);
  await settle();
  assert.deepEqual(images, ['image-a']);
  assert.equal(remote().draft, '保留正文'); assert.deepEqual(remote().quote, source);
  const refreshed = harness({ getPageState: async () => remote() }).controller;
  await ready(refreshed);
  assert.deepEqual(refreshed.getState().page.quote, source);
  assert.equal(refreshed.getState().page.draft, '保留正文');
  refreshed.dispose();
  await controller.submitDraft({ clearOnSubmit: true }); await settle();
  assert.deepEqual(controller.getState().pendingCommand?.quote, source);
  const next = { ...source, sourceFile: { root: '/work', path: 'b.bin' } };
  images = ['image-b'];
  controller.updateDraft('更新正文'); controller.setQuote(next);
  await controller.retryUnknownSubmission(); await settle();
  assert.equal(sent[0]?.commandId, sent[1]?.commandId);
  assert.deepEqual(sent[1]?.quote, source);
  assert.deepEqual(sent[1]?.imageIds, ['image-a']);
  assert.deepEqual(images, ['image-b']);
  assert.equal(controller.getState().page.draft, '更新正文');
  assert.deepEqual(controller.getState().page.quote, next);
  controller.dispose();
});

test('文件来源被明确拒绝时保留正文和引用', async () => {
  const source = { sourceKind: 'file' as const, quoteKind: 'source' as const, sourceSessionId: 'session', sourceFile: { root: '/work', path: 'missing.bin' }, text: '' as const };
  const { controller } = harness({ send: async () => { throw new AssistantApiError('INVALID_REQUEST', '文件来源已失效', 400); } });
  await ready(controller);
  controller.updateDraft('保留正文'); controller.setQuote(source);
  await controller.submitDraft(); await settle();
  assert.equal(controller.getState().page.draft, '保留正文');
  assert.deepEqual(controller.getState().page.quote, source);
  controller.dispose();
});

test('运行中不能切换智能体，追加发送需先选择追加方式', async () => {
  const { controller } = harness({ send: async (command) => receipt(command.commandId, 'running') });
  await ready(controller);
  controller.updateDraft('开始');
  await controller.submitDraft();
  await settle(3);
  const running = controller.getState();
  assert.ok(running.activePrompt);
  controller.setAgentId('agent-a');
  assert.equal(controller.getState().page.agentId ?? null, null);
  controller.updateDraft('补充');
  assert.equal(deriveSessionView(controller.getState(), controller.model, { ids: () => [], ready: true }).canSubmit, false);
  controller.selectStreamingBehavior('followUp');
  assert.equal(deriveSessionView(controller.getState(), controller.model, { ids: () => [], ready: true }).canSubmit, true);
  controller.dispose();
});

for (const clearOnSubmit of [false, true]) test(`附件未完成时禁发；未知结果重试沿用原身份并保留新草稿（立即清空：${clearOnSubmit}）`, async () => {
  let attempts = 0;
  const { controller, sent } = harness({ send: async command => {
    if (++attempts === 1) throw new TypeError('network');
    return receipt(command.commandId, 'terminal', 'succeeded');
  } });
  await ready(controller);
  let draftId: string | undefined = 'draft-a', uploaded = false;
  controller.fileDraft = { id: () => draftId, get ready() { return uploaded; }, clear: id => { if (id === draftId) draftId = undefined; }, restore: async () => {} };
  controller.updateDraft('读取附件');
  await controller.submitDraft();
  assert.equal(sent.length, 0);
  uploaded = true;
  await controller.submitDraft({ clearOnSubmit }); await settle();
  assert.equal(controller.getState().pendingCommand?.attachmentDraftId, 'draft-a');
  draftId = 'draft-b'; controller.imageDraftChanged(); controller.updateDraft('下一份文件');
  await controller.retryUnknownSubmission(); await settle();
  assert.equal(sent[0]?.commandId, sent[1]?.commandId);
  assert.equal(sent[1]?.attachmentDraftId, 'draft-a');
  assert.equal(draftId, 'draft-b');
  assert.equal(controller.getState().page.draft, '下一份文件');
  controller.dispose();
});

test('服务端草稿须在电脑处理：正文可读、本地文字保留、禁止发送，重新读取后恢复', async () => {
  let locked = true;
  const remote: AssistantPageState = { draft: '', anchorEntryId: null, anchorOffsetPx: 0, quote: null, agentId: 'agent', revision: 3 };
  const conflict = () => new AssistantApiError('PAGE_STATE_CONFLICT', '请先在电脑上处理', 409);
  const { controller, sent } = harness({
    getPageState: async () => { if (locked) throw conflict(); return remote; },
    putPageState: async (_session, state) => { if (locked) throw conflict(); return { ...remote, ...state, quote: null, revision: 4 }; },
  });
  await ready(controller);
  assert.equal(controller.getState().draftLocked, true);
  assert.equal(controller.getState().saveFeedback.message, '请先在电脑上处理');

  // 编辑不会解除锁定，也不能借此发送。
  controller.updateDraft('还没发送');
  await controller.submitDraft();
  await settle();
  assert.equal(sent.length, 0);
  assert.equal(controller.getState().page.draft, '还没发送');
  assert.equal(controller.getState().draftLocked, true);

  locked = false;
  controller.retrySave();
  await settle();
  assert.equal(controller.getState().draftLocked, false);
  assert.equal(controller.getState().page.draft, '还没发送');
  assert.equal(controller.getState().page.agentId, 'agent');
  await controller.submitDraft();
  await settle();
  assert.equal(sent[0]?.agentId, 'agent');
});

test('编辑途中服务端草稿变为不可用：保存冲突后锁定并保留文字', async () => {
  let locked = false;
  const remote: AssistantPageState = { draft: '', anchorEntryId: null, anchorOffsetPx: 0, quote: null, revision: 1 };
  const conflict = () => new AssistantApiError('PAGE_STATE_CONFLICT', '请先在电脑上处理', 409);
  const { controller, sent } = harness({
    getPageState: async () => { if (locked) throw conflict(); return remote; },
    putPageState: async () => { throw conflict(); },
  });
  await ready(controller);
  locked = true;
  controller.updateDraft('手机上的文字');
  await settle();
  assert.equal(controller.getState().draftLocked, true);
  await controller.submitDraft();
  assert.equal(sent.length, 0);
  assert.equal(controller.getState().page.draft, '手机上的文字');
});
