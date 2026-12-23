import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import sharp from 'sharp';
import { ImageService } from '../src/application/image-service.js';
import type {
  AssistantPublicEvent,
  CoordinatorRuntimeConfig,
  SendAssistantMessageCommand,
} from '@multivac/contracts';
import { AssistantEventProjector } from '../src/application/assistant-event-projector.js';
import { AssistantEventStream } from '../src/application/assistant-event-stream.js';
import { AssistantSessionService } from '../src/application/assistant-session-service.js';
import {
  AssistantTurnCommandService,
  AssistantTurnCommandServiceError,
} from '../src/application/assistant-turn-command-service.js';
import { FakeCoordinatorAdapter } from '../src/runtime/executors/fake-coordinator-adapter.js';
import { SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';

const config: CoordinatorRuntimeConfig = {
  systemPrompt: '你是 Multivac。',
  authorizedContext: [],
  model: { provider: 'fake', modelId: 'fake', thinkingLevel: 'off' },
  retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 },
  compaction: { enabled: false, reserveTokens: 1_000, keepRecentTokens: 2_000 },
};

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: Deferred<T>['resolve'];
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

function waitForEvents(
  stream: AssistantEventStream,
  count: number,
  predicate: (event: AssistantPublicEvent) => boolean,
): Promise<AssistantPublicEvent[]> {
  return new Promise((resolve) => {
    const matched: AssistantPublicEvent[] = [];
    const unsubscribe = stream.subscribe((event) => {
      if (!predicate(event)) return;
      matched.push(event);
      if (matched.length === count) {
        unsubscribe();
        resolve(matched);
      }
    });
  });
}

async function harness(
  promptDelayMs = 0,
  promptBarrier?: Promise<void>,
  barriers: {
    promptCompletionBarrier?: Promise<void>;
    promptReturnBarrier?: Promise<void>;
    abortBarrier?: Promise<void>;
  } = {},
  resolveFileQuote?: (quote: import('@multivac/contracts').AssistantFileQuote) => Promise<import('@multivac/contracts').CoordinatorFileQuote>,
) {
  const root = await mkdtemp(join(tmpdir(), 'multivac-assistant-turn-'));
  const store = new SqliteAssistantStore(join(root, 'data.sqlite'));
  const adapter = new FakeCoordinatorAdapter({
    promptDelayMs,
    promptBarrier,
    ...barriers,
  });
  const commandRepository = store.commands;
  const eventRepository = store.events;
  const eventStream = new AssistantEventStream();
  const sessionService = new AssistantSessionService({
    resolveWorkingDirectory: () => ({ kind: 'session-temp', path: '/workspace' }),
    adapter,
    bindingRepository: store.bindings,
    pageStateRepository: store.pageStates,
    eventRepository,
    runtimeConfig: config,
  });
  await sessionService.initialize();
  const commandService = new AssistantTurnCommandService({
    images: new ImageService(store.images, join(root, 'images'), () => {}),
    sessionService,
    adapter,
    commandRepository,
    eventStream,
    ...(resolveFileQuote ? { resolveFileQuote } : {}),
  });
  const projector = new AssistantEventProjector({
    adapter,
    eventRepository,
    eventStream,
    assistantSessionId: 'global-coordinator',
    currentPromptCommandId: () => commandService.currentPromptCommandId(),
  });
  projector.start();
  return {
    root,
    store,
    adapter,
    commandRepository,
    eventRepository,
    eventStream,
    commandService,
    projector,
    async close() {
      projector.close();
      adapter.dispose();
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

function send(commandId: string, text: string, streamingBehavior?: 'steer' | 'followUp'):
SendAssistantMessageCommand {
  return {
    commandId,
    assistantSessionId: 'global-coordinator',
    text,
    contextRefs: [],
    ...(streamingBehavior ? { streamingBehavior } : {}),
  };
}

test('文件来源发送前复核，重放不重复发送，类型与位置参与幂等且跨会话拒绝', async () => {
  let valid = true;
  let checked = 0;
  const target = await harness(0, undefined, {}, async quote => {
    checked++;
    if (!valid) throw new Error('文件来源已失效');
    return { sourceKind: 'file', quoteKind: quote.quoteKind, sourceFile: quote.sourceFile, text: quote.text, source: { sessionId: quote.sourceSessionId, title: '来源' } };
  });
  const quote = { sourceKind: 'file' as const, quoteKind: 'source' as const, sourceSessionId: 'global-coordinator', sourceFile: { root: '/workspace', path: 'a.bin' }, text: '' as const };
  try {
    const command = { ...send('file-source', '检查来源'), quote };
    const result = await target.commandService.send(command);
    assert.equal(checked, 2);
    valid = false;
    assert.deepEqual(await target.commandService.send(command), result);
    assert.equal(checked, 2);
    assert.equal(target.adapter.calls.filter(call => call.method === 'prompt').length, 1);
    await assert.rejects(target.commandService.send({ ...command, quote: { ...quote, sourceFile: { ...quote.sourceFile, path: 'b.bin' } } }), /commandId 已被不同请求使用/);
    await assert.rejects(target.commandService.send({ ...command, commandId: 'invalid-source' }), /文件来源已失效/);
    assert.equal(target.commandService.get('invalid-source').receipt, null);
    await assert.rejects(target.commandService.send({ ...command, commandId: 'foreign-source', quote: { ...quote, sourceSessionId: 'other' } }), /所属工作会话/);
    assert.equal(checked, 3);
  } finally { await target.close(); }
});

test('同 commandId 并发同 payload 单飞，不同 fingerprint 在 barrier 前立即冲突', async () => {
  let releasePrompt!: () => void;
  const promptBarrier = new Promise<void>((resolve) => { releasePrompt = resolve; });
  const target = await harness(0, promptBarrier);
  try {
    const command = send('singleflight-1', '  保留原始正文\n  ');
    const firstPromise = target.commandService.send(command);
    const secondPromise = target.commandService.send(command);
    await assert.rejects(
      target.commandService.send(send('singleflight-1', '不同正文')),
      (error: unknown) => error instanceof AssistantTurnCommandServiceError &&
        error.code === 'COMMAND_ID_CONFLICT',
    );
    await assert.rejects(
      target.commandService.cancel({
        commandId: 'singleflight-1', assistantSessionId: 'global-coordinator',
      }),
      (error: unknown) => error instanceof AssistantTurnCommandServiceError &&
        error.code === 'COMMAND_ID_CONFLICT',
    );
    await assert.rejects(
      target.commandService.send({ ...command, assistantSessionId: 'other-session' }),
      (error: unknown) => error instanceof AssistantTurnCommandServiceError &&
        error.code === 'COMMAND_ID_CONFLICT',
    );
    assert.equal(target.adapter.calls.filter((call) => call.method === 'prompt').length, 1);
    assert.equal(target.commandService.get('singleflight-1').status, 'handed_to_pi');

    releasePrompt();
    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    assert.deepEqual(first, second);
    assert.equal(first.terminalOutcome, 'succeeded');
    assert.ok(first.runtimeEntryId?.includes('assistant'));
    assert.equal(target.adapter.calls.filter((call) => call.method === 'prompt').length, 1);

    const inspection = new DatabaseSync(join(target.root, 'data.sqlite'), { readOnly: true });
    const persisted = JSON.stringify({
      commands: inspection.prepare('SELECT * FROM assistant_command_receipt').all(),
      events: inspection.prepare('SELECT * FROM assistant_event_projection').all(),
    });
    inspection.close();
    assert.equal(persisted.includes(command.text), false);
    assert.equal(
      target.adapter.calls.find((call) => call.method === 'prompt' && 'text' in call)?.text,
      command.text,
    );
    assert.equal(target.adapter.calls.filter((call) => call.method === 'prompt').length, 1);
  } finally {
    releasePrompt();
    await target.close();
  }
});

test('纯图片发送保留真实附件，重放不重复消息，换图冲突，不支持模型不降级', async () => {
  const target = await harness();
  try {
    const images = new ImageService(target.store.images, join(target.root, 'images'), () => {});
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer();
    const image = await images.upload('global-coordinator', png);
    const command = { ...send('image-send', ''), imageIds: [image.id] };
    const receipt = await target.commandService.send(command);
    assert.equal(receipt.terminalOutcome, 'succeeded');
    assert.deepEqual(await target.commandService.send(command), receipt);
    await assert.rejects(target.commandService.send({ ...command, imageIds: ['a'.repeat(64)] }), /不同/);
    const snapshot = target.adapter.readActiveBranch('global-coordinator');
    assert.ok(snapshot.ok);
    assert.deepEqual(snapshot.value.messages.filter(message => message.role === 'user').map(message => message.imageIds), [[image.id]]);
    assert.equal(JSON.stringify(target.eventRepository.listAfter('0')).includes(png.toString('base64')), false);
    target.adapter.supportsImageInput = () => false;
    await assert.rejects(target.commandService.send({ ...command, commandId: 'unsupported' }), /不支持图片/);
    assert.equal(target.commandRepository.get('unsupported'), undefined);
    await images.remove('global-coordinator', image.id);
    assert.ok(await images.read('global-coordinator', image.id));
  } finally { await target.close(); }
});

test('已完成 commandId 的 behavior、session 与命令 kind 变化稳定冲突', async () => {
  const target = await harness();
  try {
    await target.commandService.send(send('persisted-conflict', '原始正文'));
    for (const conflicting of [
      () => target.commandService.send(send('persisted-conflict', '原始正文', 'followUp')),
      () => target.commandService.send({
        ...send('persisted-conflict', '原始正文'), assistantSessionId: 'other-session',
      }),
      () => target.commandService.cancel({
        commandId: 'persisted-conflict', assistantSessionId: 'global-coordinator',
      }),
    ]) {
      await assert.rejects(
        conflicting(),
        (error: unknown) => error instanceof AssistantTurnCommandServiceError &&
          error.code === 'COMMAND_ID_CONFLICT',
      );
    }
    assert.equal(target.adapter.calls.filter((call) => call.method === 'prompt').length, 1);
  } finally {
    await target.close();
  }
});

test('空闲只允许 prompt，流式必须明确 steer/followUp，取消只调用 abort', async () => {
  const promptCompletion = deferred<void>();
  const target = await harness(0, undefined, {
    promptCompletionBarrier: promptCompletion.promise,
  });
  try {
    const idleMismatch = await target.commandService.send(send('idle-steer', '调整', 'steer'));
    assert.equal(idleMismatch.terminalOutcome, 'rejected');
    assert.equal(target.adapter.calls.some((call) => call.method === 'steer'), false);

    const processing = waitForEvents(
      target.eventStream,
      1,
      (event) => event.type === 'assistant.run.processing',
    );
    const prompt = target.commandService.send(send('prompt-running', '启动慢任务'));
    await processing;
    assert.deepEqual(target.adapter.isStreaming('global-coordinator'), { ok: true, value: true });

    const missingBehavior = await target.commandService.send(send('missing-behavior', '运行中消息'));
    assert.equal(missingBehavior.terminalOutcome, 'rejected');
    const steer = await target.commandService.send(send('steer-1', '立即调整', 'steer'));
    const followUp = await target.commandService.send(send('follow-1', '完成后继续', 'followUp'));
    assert.equal(steer.terminalOutcome, 'accepted');
    assert.equal(followUp.terminalOutcome, 'accepted');

    const cancelled = await target.commandService.cancel({
      commandId: 'cancel-1', assistantSessionId: 'global-coordinator',
    });
    assert.equal(cancelled.terminalOutcome, 'accepted');
    assert.equal(target.adapter.calls.filter((call) => call.method === 'abort').length, 1);
    promptCompletion.resolve();
    assert.equal((await prompt).terminalOutcome, 'cancelled');
  } finally {
    promptCompletion.resolve();
    await target.close();
  }
});

test('prompt 已由 Pi terminal 时取消返回 no-active-turn，且不调用 abort 或覆盖 succeeded', async () => {
  const promptReturn = deferred<void>();
  const target = await harness(0, undefined, { promptReturnBarrier: promptReturn.promise });
  try {
    const succeeded = waitForEvents(
      target.eventStream,
      1,
      (event) => event.type === 'assistant.run.succeeded',
    );
    const prompt = target.commandService.send(send('terminal-before-cancel', '先完成再取消'));
    await succeeded;
    assert.equal(target.commandService.get('terminal-before-cancel').receipt?.terminalOutcome, 'succeeded');

    const cancel = await target.commandService.cancel({
      commandId: 'terminal-before-cancel-command',
      assistantSessionId: 'global-coordinator',
    });
    assert.equal(cancel.terminalOutcome, 'rejected');
    assert.equal(cancel.error?.code, 'COMMAND_STATE_MISMATCH');
    assert.equal(target.adapter.calls.filter((call) => call.method === 'abort').length, 0);
    assert.equal(target.commandService.get('terminal-before-cancel').receipt?.terminalOutcome, 'succeeded');

    promptReturn.resolve();
    assert.equal((await prompt).terminalOutcome, 'succeeded');
  } finally {
    promptReturn.resolve();
    await target.close();
  }
});

test('同一活跃 prompt 的重复与不同 commandId 并发取消共享一次 abort 和各自幂等回执', async () => {
  const promptCompletion = deferred<void>();
  const abortBarrier = deferred<void>();
  const target = await harness(0, undefined, {
    promptCompletionBarrier: promptCompletion.promise,
    abortBarrier: abortBarrier.promise,
  });
  try {
    const processing = waitForEvents(
      target.eventStream,
      1,
      (event) => event.type === 'assistant.run.processing',
    );
    const prompt = target.commandService.send(send('cancel-singleflight-prompt', '等待并发取消'));
    await processing;

    const handedCancels = waitForEvents(
      target.eventStream,
      2,
      (event) => event.type === 'assistant.command.handed_to_pi' && event.data.dispatchMode === 'abort',
    );
    const repeatedCommand = {
      commandId: 'cancel-singleflight-a',
      assistantSessionId: 'global-coordinator',
    } as const;
    const first = target.commandService.cancel(repeatedCommand);
    const duplicate = target.commandService.cancel(repeatedCommand);
    const distinct = target.commandService.cancel({
      commandId: 'cancel-singleflight-b',
      assistantSessionId: 'global-coordinator',
    });
    await handedCancels;
    assert.equal(target.adapter.calls.filter((call) => call.method === 'abort').length, 1);

    abortBarrier.resolve();
    const [firstReceipt, duplicateReceipt, distinctReceipt] = await Promise.all([
      first,
      duplicate,
      distinct,
    ]);
    assert.deepEqual(duplicateReceipt, firstReceipt);
    assert.equal(firstReceipt.terminalOutcome, 'accepted');
    assert.equal(distinctReceipt.terminalOutcome, 'accepted');
    assert.notEqual(distinctReceipt.commandId, firstReceipt.commandId);

    promptCompletion.resolve();
    assert.equal((await prompt).terminalOutcome, 'cancelled');
    assert.equal(target.adapter.calls.filter((call) => call.method === 'abort').length, 1);

    const events = target.eventRepository.listAfter('0');
    for (const commandId of ['cancel-singleflight-a', 'cancel-singleflight-b']) {
      assert.deepEqual(
        events.filter((event) => event.commandId === commandId).map((event) => event.type),
        [
          'assistant.command.accepted',
          'assistant.command.handed_to_pi',
          'assistant.command.reconciled',
        ],
      );
    }

    const eventCountBeforeReplay = target.eventRepository.listAfter('0').length;
    assert.deepEqual(await target.commandService.cancel(repeatedCommand), firstReceipt);
    assert.equal(target.eventRepository.listAfter('0').length, eventCountBeforeReplay);
    await assert.rejects(
      target.commandService.cancel({
        ...repeatedCommand,
        assistantSessionId: 'other-session',
      }),
      (error: unknown) => error instanceof AssistantTurnCommandServiceError &&
        error.code === 'COMMAND_ID_CONFLICT',
    );
    assert.equal(target.adapter.calls.filter((call) => call.method === 'abort').length, 1);
  } finally {
    abortBarrier.resolve();
    promptCompletion.resolve();
    await target.close();
  }
});

test('cancel 与 prompt terminal 竞争时以 Pi succeeded 事实收敛，不伪造 cancelled', async () => {
  const promptCompletion = deferred<void>();
  const abortBarrier = deferred<void>();
  const target = await harness(0, undefined, {
    promptCompletionBarrier: promptCompletion.promise,
    abortBarrier: abortBarrier.promise,
  });
  try {
    const processing = waitForEvents(
      target.eventStream,
      1,
      (event) => event.type === 'assistant.run.processing',
    );
    const prompt = target.commandService.send(send('cancel-terminal-race', 'Pi 先完成'));
    await processing;

    const cancelHanded = waitForEvents(
      target.eventStream,
      1,
      (event) => event.type === 'assistant.command.handed_to_pi' && event.data.dispatchMode === 'abort',
    );
    const cancel = target.commandService.cancel({
      commandId: 'cancel-terminal-race-command',
      assistantSessionId: 'global-coordinator',
    });
    await cancelHanded;

    promptCompletion.resolve();
    const promptReceipt = await prompt;
    assert.equal(promptReceipt.terminalOutcome, 'succeeded');
    abortBarrier.resolve();
    assert.equal((await cancel).terminalOutcome, 'accepted');
    assert.equal(target.commandService.get('cancel-terminal-race').receipt?.terminalOutcome, 'succeeded');
    assert.equal(
      target.eventRepository.listAfter('0').some((event) => event.type === 'assistant.run.cancelled'),
      false,
    );
  } finally {
    promptCompletion.resolve();
    abortBarrier.resolve();
    await target.close();
  }
});

test('安全投影显式持久化正文与 thinking，重复源事件不分配第二个 cursor', async () => {
  const target = await harness();
  try {
    const base = {
      eventId: 'pi-1:99',
      cursor: 'pi-1:99',
      sequence: 99,
      sourceInstanceId: 'same-process',
      assistantSessionId: 'global-coordinator',
      runtimeSessionId: 'pi-1',
      occurredAt: '2026-09-14T08:00:00.000Z',
    };
    const thinking = target.projector.project({
      ...base,
      type: 'coordinator.message.delta',
      messageId: 'assistant:1',
      channel: 'thinking',
      delta: '公开展示的推理',
    });
    assert.equal(thinking?.type, 'assistant.thinking.delta');
    assert.deepEqual(thinking?.data, {
      runtimeSessionId: 'pi-1', messageId: 'assistant:1', delta: '公开展示的推理', deltaTruncated: false,
    });
    const textEvent = {
      ...base, type: 'coordinator.message.delta' as const, messageId: 'assistant:1',
      channel: 'text' as const, delta: '公开正文',
    };
    assert.deepEqual(target.projector.project(textEvent)?.data, {
      runtimeSessionId: 'pi-1', messageId: 'assistant:1', delta: '公开正文',
    });
    assert.equal(target.projector.project(textEvent), null);
    const event = {
      ...base,
      type: 'coordinator.tool.started' as const,
      toolCallId: 'tool-1',
      toolName: 'propose_task',
      argumentKeys: ['secret'],
    };
    const first = target.projector.project(event);
    const duplicate = target.projector.project(event);
    assert.ok(first);
    assert.equal(duplicate, null);
    assert.equal(target.eventRepository.latestCursor(), first.cursor);
    assert.equal(JSON.stringify(target.eventRepository.listAfter('0')).includes('secret'), false);
    assert.equal(JSON.stringify(target.eventRepository.listAfter('0')).includes('公开展示的推理'), true);
    assert.equal(JSON.stringify(target.eventRepository.listAfter('0')).includes('绝不能落盘'), false);
  } finally {
    await target.close();
  }
});

test('服务重启对 accepted/handoff 命令只做中断对账，不重放 Pi', async () => {
  const target = await harness();
  try {
    const binding = target.adapter.readActiveBranch('global-coordinator');
    assert.equal(binding.ok, true);
    target.commandRepository.createAccepted({
      commandId: 'restart-accepted',
      assistantSessionId: 'global-coordinator',
      kind: 'send',
      payloadFingerprint: 'fingerprint-1',
      runtimeSessionId: binding.ok ? binding.value.runtimeSessionId : 'pi-missing',
    });
    target.commandRepository.createAccepted({
      commandId: 'restart-handed',
      assistantSessionId: 'global-coordinator',
      kind: 'send',
      payloadFingerprint: 'fingerprint-2',
      runtimeSessionId: binding.ok ? binding.value.runtimeSessionId : 'pi-missing',
    });
    target.commandRepository.markHandedToPi('restart-handed', 'prompt');

    const restarted = new AssistantTurnCommandService({ sessionService: new AssistantSessionService({
      adapter: target.adapter, bindingRepository: target.store.bindings,
      pageStateRepository: target.store.pageStates, runtimeConfig: config, resolveWorkingDirectory: () => ({ kind: 'session-temp', path: '/workspace' }),
    }), adapter: target.adapter, commandRepository: target.commandRepository, eventStream: target.eventStream });
    await restarted.reconcileOnStartup();
    assert.equal(restarted.get('restart-accepted').receipt?.error?.code, 'COMMAND_INTERRUPTED');
    assert.equal(restarted.get('restart-handed').receipt?.status, 'terminal');
    assert.equal(target.adapter.calls.some((call) => call.method === 'prompt'), false);
  } finally {
    await target.close();
  }
});

test('关闭并重开数据库后 accepted、handed 和 running 命令全部收敛为 interrupted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-assistant-reconcile-restart-'));
  const databasePath = join(root, 'data.sqlite');
  try {
    const firstStore = new SqliteAssistantStore(databasePath);
    const firstAdapter = new FakeCoordinatorAdapter();
    const firstSession = new AssistantSessionService({
      resolveWorkingDirectory: () => ({ kind: 'session-temp', path: '/workspace' }),
      adapter: firstAdapter,
      bindingRepository: firstStore.bindings,
      pageStateRepository: firstStore.pageStates,
      runtimeConfig: config,
    });
    const binding = await firstSession.initialize();
    const firstCommands = firstStore.commands;
    for (const [commandId, phase] of [
      ['restart-phase-accepted', 'accepted'],
      ['restart-phase-handed', 'handed'],
      ['restart-phase-running', 'running'],
    ] as const) {
      firstCommands.createAccepted({
        commandId,
        assistantSessionId: 'global-coordinator',
        kind: 'send',
        payloadFingerprint: `${commandId}-fingerprint`,
        runtimeSessionId: binding.runtimeSessionId,
      });
      if (phase !== 'accepted') firstCommands.markHandedToPi(commandId, 'prompt');
      if (phase === 'running') firstCommands.markRunning(commandId, 'old-run-ref');
    }
    firstAdapter.dispose();
    firstStore.close();

    const secondStore = new SqliteAssistantStore(databasePath);
    const secondAdapter = new FakeCoordinatorAdapter();
    const secondEvents = new AssistantEventStream();
    const secondCommands = secondStore.commands;
    const secondService = new AssistantSessionService({
      resolveWorkingDirectory: () => ({ kind: 'session-temp', path: '/workspace' }),
      adapter: secondAdapter,
      bindingRepository: secondStore.bindings,
      pageStateRepository: secondStore.pageStates,
      eventRepository: secondStore.events,
      runtimeConfig: config,
    });
    const commandService = new AssistantTurnCommandService({
      sessionService: secondService,
      adapter: secondAdapter,
      commandRepository: secondCommands,
      eventStream: secondEvents,
    });
    await commandService.reconcileOnStartup();

    for (const commandId of [
      'restart-phase-accepted',
      'restart-phase-handed',
      'restart-phase-running',
    ]) {
      const receipt = commandService.get(commandId).receipt;
      assert.equal(receipt?.status, 'terminal');
      assert.equal(receipt?.terminalOutcome, 'failed');
      assert.equal(receipt?.error?.code, 'COMMAND_INTERRUPTED');
    }
    assert.equal(commandService.currentPromptCommandId(), null);
    assert.equal(secondAdapter.calls.some((call) => call.method === 'prompt'), false);
    secondAdapter.dispose();
    secondStore.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('命令查询逐步区分 unknown、accepted、handed、running 和 terminal', async () => {
  const target = await harness();
  try {
    assert.equal(target.commandService.get('status-1').status, 'unknown');
    target.commandRepository.createAccepted({
      commandId: 'status-1',
      assistantSessionId: 'global-coordinator',
      kind: 'send',
      payloadFingerprint: 'fingerprint',
      runtimeSessionId: 'pi-fake-global-coordinator',
    });
    assert.equal(target.commandService.get('status-1').status, 'accepted');
    target.commandRepository.markHandedToPi('status-1', 'prompt');
    assert.equal(target.commandService.get('status-1').status, 'handed_to_pi');
    target.commandRepository.markRunning('status-1', 'pi-turn-ref');
    assert.equal(target.commandService.get('status-1').status, 'running');
    target.commandRepository.reconcile('status-1', 'succeeded');
    assert.equal(target.commandService.get('status-1').status, 'terminal');
  } finally {
    await target.close();
  }
});

test('启动对账不把当前 adapter streaming 误认为旧 provider stream 可恢复', async () => {
  const target = await harness(80);
  try {
    target.commandRepository.createAccepted({
      commandId: 'restart-running',
      assistantSessionId: 'global-coordinator',
      kind: 'send',
      payloadFingerprint: 'fingerprint-running',
      runtimeSessionId: 'pi-fake-global-coordinator',
    });
    target.commandRepository.markHandedToPi('restart-running', 'prompt');
    const restarted = new AssistantTurnCommandService({ sessionService: new AssistantSessionService({
      adapter: target.adapter, bindingRepository: target.store.bindings,
      pageStateRepository: target.store.pageStates, runtimeConfig: config, resolveWorkingDirectory: () => ({ kind: 'session-temp', path: '/workspace' }),
    }), adapter: target.adapter, commandRepository: target.commandRepository, eventStream: target.eventStream });
    await restarted.reconcileOnStartup();
    const prompt = target.adapter.prompt('global-coordinator', '恢复中的 prompt');
    await new Promise((resolve) => setTimeout(resolve, 10));

    await restarted.reconcileOnStartup();
    assert.equal(restarted.get('restart-running').status, 'terminal');
    assert.equal(
      restarted.get('restart-running').receipt?.error?.code,
      'COMMAND_INTERRUPTED',
    );
    assert.equal(restarted.currentPromptCommandId(), null);
    await prompt;
  } finally {
    await target.close();
  }
});

test('prompt pre-streaming 窗口拒绝第二个命令，进入 streaming 后才接受显式行为', async () => {
  const promptGate = deferred<void>();
  const promptCompletion = deferred<void>();
  const target = await harness(0, promptGate.promise, {
    promptCompletionBarrier: promptCompletion.promise,
  });
  try {
    // 发出消息的窗口记为这一轮的来源；steer / followUp 并入这一轮，不改变它。
    // 发送时窗口的当前视图只作为这一轮的来源；同一窗口追加的消息带来更新的视图，别的窗口的不采用。
    const homeView = { panel: 'home' as const, narrow: false, workspace: null, management: null };
    const workspaceView = { ...homeView, panel: 'workspace' as const, workspace: { workspaceId: 'default', scene: null } };
    const first = target.commandService.send(
      { ...send('pre-stream-prompt', '第一个 prompt'), view: homeView }, { windowId: 'window-a' },
    );
    while (!target.adapter.calls.some((call) => call.method === 'prompt')) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    assert.deepEqual(target.adapter.isStreaming('global-coordinator'), { ok: true, value: false });

    const missingBehavior = await target.commandService.send(
      send('pre-stream-missing', '不能成为第二个 prompt'),
    );
    assert.equal(missingBehavior.terminalOutcome, 'rejected');
    assert.equal(missingBehavior.error?.code, 'COMMAND_STATE_MISMATCH');

    for (const behavior of ['steer', 'followUp'] as const) {
      const receipt = await target.commandService.send(
        send(`pre-stream-${behavior}`, `显式 ${behavior}`, behavior),
      );
      assert.equal(receipt.terminalOutcome, 'rejected');
      assert.equal(receipt.error?.code, 'COMMAND_STATE_MISMATCH');
      assert.match(receipt.error?.message ?? '', /尚未进入可追加状态/u);
    }
    assert.equal(target.adapter.calls.filter((call) => call.method === 'prompt').length, 1);
    assert.equal(target.adapter.calls.filter((call) => call.method === 'steer').length, 0);
    assert.equal(target.adapter.calls.filter((call) => call.method === 'followUp').length, 0);
    assert.equal(target.commandService.currentPromptCommandId(), 'pre-stream-prompt');

    const processing = waitForEvents(
      target.eventStream,
      1,
      (event) => event.type === 'assistant.run.processing',
    );
    promptGate.resolve();
    await processing;
    assert.deepEqual(target.adapter.isStreaming('global-coordinator'), { ok: true, value: true });

    assert.equal(target.commandService.currentPromptWindowId(), 'window-a');
    assert.deepEqual(target.commandService.currentPromptView(), homeView);
    // Multivac 在这一轮中切换过发起窗口的界面：之后的工具调用以更新后的视图为准；不是这一轮的更新不采用。
    const navigatedView = { ...homeView, panel: 'management' as const, management: { page: 'models' as const, selection: null } };
    target.commandService.updatePromptView('another-turn', workspaceView);
    assert.deepEqual(target.commandService.currentPromptView(), homeView);
    target.commandService.updatePromptView('pre-stream-prompt', navigatedView);
    assert.deepEqual(target.commandService.currentPromptView(), navigatedView);
    const steer = await target.commandService.send(
      { ...send('streaming-steer', '进入 streaming 后 steer', 'steer'), view: workspaceView },
      { windowId: 'window-b' },
    );
    assert.deepEqual(target.commandService.currentPromptView(), navigatedView);
    const followUp = await target.commandService.send(
      { ...send('streaming-follow-up', '进入 streaming 后 followUp', 'followUp'), view: workspaceView },
      { windowId: 'window-a' },
    );
    assert.deepEqual(target.commandService.currentPromptView(), workspaceView);
    assert.equal(steer.terminalOutcome, 'accepted');
    assert.equal(followUp.terminalOutcome, 'accepted');
    assert.equal(target.adapter.calls.filter((call) => call.method === 'steer').length, 1);
    assert.equal(target.adapter.calls.filter((call) => call.method === 'followUp').length, 1);
    assert.equal(target.commandService.currentPromptWindowId(), 'window-a');

    promptCompletion.resolve();
    assert.equal((await first).terminalOutcome, 'succeeded');
    assert.equal(target.commandService.currentPromptCommandId(), null);
    assert.equal(target.commandService.currentPromptWindowId(), null);
    assert.equal(target.commandService.currentPromptView(), null);

    const afterCompletion = await target.commandService.send(
      send('post-stream-prompt', '完成后可启动下一次'),
    );
    assert.equal(afterCompletion.terminalOutcome, 'succeeded');
    assert.equal(target.adapter.calls.filter((call) => call.method === 'prompt').length, 2);
  } finally {
    promptGate.resolve();
    promptCompletion.resolve();
    await target.close();
  }
});

test('Pi 公共事件与 command receipt 在同一 SQLite 事务，更新失败时共同回滚且不广播', async () => {
  const target = await harness();
  try {
    target.commandRepository.createAccepted({
      commandId: 'atomic-projection',
      assistantSessionId: 'global-coordinator',
      kind: 'send',
      payloadFingerprint: 'atomic-fingerprint',
      runtimeSessionId: 'pi-fake-global-coordinator',
    });
    target.commandRepository.markHandedToPi('atomic-projection', 'prompt');
    const projected: AssistantPublicEvent[] = [];
    const unsubscribe = target.eventStream.subscribe((event) => projected.push(event));
    const inspection = new DatabaseSync(join(target.root, 'data.sqlite'));
    inspection.exec(`
      CREATE TRIGGER fail_atomic_projection_receipt
      BEFORE UPDATE ON assistant_command_receipt
      WHEN NEW.command_id = 'atomic-projection'
      BEGIN
        SELECT RAISE(FAIL, 'injected receipt failure');
      END;
    `);
    const projector = new AssistantEventProjector({
      adapter: target.adapter,
      eventRepository: target.eventRepository,
      eventStream: target.eventStream,
      assistantSessionId: 'global-coordinator',
      currentPromptCommandId: () => 'atomic-projection',
    });
    const event = {
      eventId: 'pi-atomic:boot-1:1',
      cursor: 'pi-atomic:boot-1:1',
      sequence: 1,
      sourceInstanceId: 'boot-1',
      assistantSessionId: 'global-coordinator',
      runtimeSessionId: 'pi-atomic',
      occurredAt: '2026-09-14T08:00:00.000Z',
      type: 'coordinator.run.started' as const,
    };

    assert.throws(() => projector.project(event), /injected receipt failure/u);
    assert.equal(target.commandRepository.get('atomic-projection')?.status, 'handed_to_pi');
    assert.equal(
      inspection.prepare(`
        SELECT COUNT(*) AS count FROM assistant_event_projection
        WHERE source_key LIKE 'pi:pi-atomic:%'
      `).get().count,
      0,
    );
    assert.deepEqual(projected, []);

    inspection.exec('DROP TRIGGER fail_atomic_projection_receipt;');
    const stored = projector.project(event);
    assert.ok(stored);
    assert.equal(target.commandRepository.get('atomic-projection')?.status, 'running');
    assert.deepEqual(projected.map((item) => item.eventId), [stored.eventId]);
    unsubscribe();
    inspection.close();
  } finally {
    await target.close();
  }
});

test('Pi terminal 投影与 command receipt 原子提交，回执更新失败时共同回滚', async () => {
  const target = await harness();
  try {
    target.commandRepository.createAccepted({
      commandId: 'atomic-terminal',
      assistantSessionId: 'global-coordinator',
      kind: 'send',
      payloadFingerprint: 'atomic-terminal-fingerprint',
      runtimeSessionId: 'pi-fake-global-coordinator',
    });
    target.commandRepository.markHandedToPi('atomic-terminal', 'prompt');
    const projected: AssistantPublicEvent[] = [];
    const unsubscribe = target.eventStream.subscribe((event) => projected.push(event));
    const inspection = new DatabaseSync(join(target.root, 'data.sqlite'));
    inspection.exec(`
      CREATE TRIGGER fail_atomic_terminal_receipt
      BEFORE UPDATE ON assistant_command_receipt
      WHEN NEW.command_id = 'atomic-terminal'
      BEGIN
        SELECT RAISE(FAIL, 'injected terminal receipt failure');
      END;
    `);
    const projector = new AssistantEventProjector({
      adapter: target.adapter,
      eventRepository: target.eventRepository,
      eventStream: target.eventStream,
      assistantSessionId: 'global-coordinator',
      currentPromptCommandId: () => 'atomic-terminal',
    });
    const event = {
      eventId: 'pi-terminal:boot-1:2',
      cursor: 'pi-terminal:boot-1:2',
      sequence: 2,
      sourceInstanceId: 'boot-1',
      assistantSessionId: 'global-coordinator',
      runtimeSessionId: 'pi-terminal',
      occurredAt: '2026-09-14T08:00:01.000Z',
      type: 'coordinator.run.completed' as const,
    };

    assert.throws(() => projector.project(event), /injected terminal receipt failure/u);
    assert.equal(target.commandRepository.get('atomic-terminal')?.status, 'handed_to_pi');
    assert.equal(
      inspection.prepare(`
        SELECT COUNT(*) AS count FROM assistant_event_projection
        WHERE source_key LIKE 'pi:pi-terminal:%'
      `).get().count,
      0,
    );
    assert.deepEqual(projected, []);

    inspection.exec('DROP TRIGGER fail_atomic_terminal_receipt;');
    const stored = projector.project(event);
    assert.ok(stored);
    const receipt = target.commandRepository.get('atomic-terminal');
    assert.equal(receipt?.status, 'terminal');
    assert.equal(receipt?.terminalOutcome, 'succeeded');
    assert.deepEqual(projected.map((item) => item.eventId), [stored.eventId]);
    unsubscribe();
    inspection.close();
  } finally {
    await target.close();
  }
});

test('关闭并重建 store、adapter 和 service 后，同 sequence 的新 source instance 仍完整投影', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multivac-assistant-turn-restart-source-'));
  const databasePath = join(root, 'data.sqlite');

  const createRuntime = async (sourceInstanceId: string) => {
    const store = new SqliteAssistantStore(databasePath);
    const adapter = new FakeCoordinatorAdapter({ sourceInstanceIdFactory: () => sourceInstanceId });
    const commandRepository = store.commands;
    const eventRepository = store.events;
    const eventStream = new AssistantEventStream();
    const sessionService = new AssistantSessionService({
      resolveWorkingDirectory: () => ({ kind: 'session-temp', path: '/workspace' }),
      adapter,
      bindingRepository: store.bindings,
      pageStateRepository: store.pageStates,
      eventRepository,
      runtimeConfig: config,
    });
    await sessionService.initialize();
    const commandService = new AssistantTurnCommandService({
      sessionService,
      adapter,
      commandRepository,
      eventStream,
    });
    const projector = new AssistantEventProjector({
      adapter,
      eventRepository,
      eventStream,
      assistantSessionId: 'global-coordinator',
      currentPromptCommandId: () => commandService.currentPromptCommandId(),
    });
    projector.start();
    return { store, adapter, commandService, eventRepository, projector };
  };

  try {
    const first = await createRuntime('boot-1');
    assert.equal((await first.commandService.send(send('restart-source-1', '第一次运行'))).terminalOutcome, 'succeeded');
    first.projector.close();
    first.adapter.dispose();
    first.store.close();

    const second = await createRuntime('boot-2');
    assert.equal((await second.commandService.send(send('restart-source-2', '第二次运行'))).terminalOutcome, 'succeeded');
    const events = second.eventRepository.listAfter('0');
    assert.equal(events.filter((event) => event.type === 'assistant.run.processing').length, 2);
    assert.equal(events.filter((event) => event.type === 'assistant.run.succeeded').length, 2);
    const inspection = new DatabaseSync(databasePath, { readOnly: true });
    const sourceKeys = inspection.prepare(`
      SELECT source_key FROM assistant_event_projection
      WHERE source_key LIKE 'pi:%' ORDER BY cursor
    `).all() as Array<{ source_key: string }>;
    inspection.close();
    assert.equal(sourceKeys.some((row) => row.source_key.includes(':boot-1:')), true);
    assert.equal(sourceKeys.some((row) => row.source_key.includes(':boot-2:')), true);
    assert.equal(new Set(sourceKeys.map((row) => row.source_key)).size, sourceKeys.length);
    second.projector.close();
    second.adapter.dispose();
    second.store.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('prompt 未结束时已经保存用户锚点，最终回复锚点仍优先且不泄露内部历史边界', async () => {
  const completion = deferred<void>();
  const target = await harness(0, undefined, { promptCompletionBarrier: completion.promise });
  try {
    const processing = waitForEvents(target.eventStream, 1, event => event.type === 'assistant.run.processing');
    const pending = target.commandService.send(send('anchor-before-restart', '这轮还没有回复'));
    await processing;
    const anchor = target.commandRepository.getPromptAnchor('anchor-before-restart');
    assert.ok(anchor?.userRuntimeEntryId);
    assert.equal(target.commandRepository.get('anchor-before-restart')!.runtimeEntryId, null);
    assert.deepEqual(target.commandRepository.listCommandAnchors('global-coordinator'), [{ commandId: 'anchor-before-restart', runtimeEntryId: anchor.userRuntimeEntryId }]);
    const branch = target.adapter.readActiveBranch('global-coordinator');
    assert.ok(branch.ok);
    assert.equal(branch.value.messages.find(message => message.runtimeEntryId === anchor.userRuntimeEntryId)?.role, 'user');
    // 新开数据库连接读取同一份落盘事实，用户锚点不依赖旧进程内存。
    const inspection = new SqliteAssistantStore(join(target.root, 'data.sqlite'));
    try { assert.deepEqual(inspection.commands.getPromptAnchor('anchor-before-restart'), anchor); }
    finally { inspection.close(); }
    completion.resolve();
    const receipt = await pending;
    assert.equal(receipt.terminalOutcome, 'succeeded');
    assert.notEqual(receipt.runtimeEntryId, anchor.userRuntimeEntryId);
    assert.deepEqual(target.commandRepository.listCommandAnchors('global-coordinator'), [{ commandId: 'anchor-before-restart', runtimeEntryId: receipt.runtimeEntryId! }]);
    assert.equal('baselineRuntimeEntryId' in receipt, false);
  } finally { completion.resolve(); await target.close(); }
});

test('用户历史已保存但锚点未写入时，启动恢复按发送前边界补齐中断命令的用户锚点', async () => {
  const target = await harness();
  try {
    const before = target.adapter.readActiveBranch('global-coordinator'); assert.ok(before.ok);
    target.commandRepository.createAccepted({ commandId: 'crashed-between-writes', assistantSessionId: 'global-coordinator', kind: 'send',
      payloadFingerprint: 'crash-fingerprint', runtimeSessionId: before.value.runtimeSessionId });
    target.commandRepository.markHandedToPi('crashed-between-writes', 'prompt');
    target.commandRepository.preparePromptAnchor('crashed-between-writes', before.value.messages.at(-1)?.runtimeEntryId ?? null);
    // 模拟 Pi 历史已经落盘而进程没有来得及保存命令终态；直接调用适配器不设置活跃命令。
    await target.adapter.prompt('global-coordinator', '崩溃窗口的提问');
    const history = target.adapter.readActiveBranch('global-coordinator'); assert.ok(history.ok);
    const user = history.value.messages.find(message => message.role === 'user' && message.text === '崩溃窗口的提问')!;
    assert.equal(target.commandRepository.getPromptAnchor('crashed-between-writes')!.userRuntimeEntryId, null);
    const recovered = new AssistantTurnCommandService({ adapter: target.adapter, commandRepository: target.commandRepository, eventStream: target.eventStream,
      sessionService: new AssistantSessionService({ adapter: target.adapter, bindingRepository: target.store.bindings,
        pageStateRepository: target.store.pageStates, runtimeConfig: config, resolveWorkingDirectory: () => ({ kind: 'session-temp', path: '/workspace' }) }) });
    recovered.reconcileStartupReceipts();
    assert.equal(recovered.get('crashed-between-writes').receipt?.error?.code, 'COMMAND_INTERRUPTED');
    assert.equal(target.commandRepository.listCommandAnchors('global-coordinator').find(anchor => anchor.commandId === 'crashed-between-writes')?.runtimeEntryId, user.runtimeEntryId);
    await target.commandService.send(send('after-crash-new', '新的提问'));
    assert.equal(target.commandRepository.listCommandAnchors('global-coordinator').find(anchor => anchor.commandId === 'crashed-between-writes')?.runtimeEntryId, user.runtimeEntryId);
  } finally { await target.close(); }
});

test('历史边界已离开分支或旧命令没有边界时，中断恢复不按正文和时间猜测新用户消息', async () => {
  const target = await harness();
  try {
    const branch = target.adapter.readActiveBranch('global-coordinator'); assert.ok(branch.ok);
    for (const commandId of ['missing-boundary', 'legacy-without-boundary']) {
      target.commandRepository.createAccepted({ commandId, assistantSessionId: 'global-coordinator', kind: 'send', payloadFingerprint: commandId, runtimeSessionId: branch.value.runtimeSessionId });
      target.commandRepository.markHandedToPi(commandId, 'prompt');
    }
    target.commandRepository.preparePromptAnchor('missing-boundary', 'entry-no-longer-on-branch');
    const recovered = new AssistantTurnCommandService({ adapter: target.adapter, commandRepository: target.commandRepository, eventStream: target.eventStream,
      sessionService: new AssistantSessionService({ adapter: target.adapter, bindingRepository: target.store.bindings,
        pageStateRepository: target.store.pageStates, runtimeConfig: config, resolveWorkingDirectory: () => ({ kind: 'session-temp', path: '/workspace' }) }) });
    recovered.reconcileStartupReceipts();
    await target.adapter.prompt('global-coordinator', '时间和正文不能证明归属');
    recovered.reconcileStartupReceipts();
    assert.deepEqual(target.commandRepository.listCommandAnchors('global-coordinator'), []);
    assert.equal(target.commandRepository.getPromptAnchor('missing-boundary')!.userRuntimeEntryId, null);
    assert.equal(recovered.get('legacy-without-boundary').receipt?.error?.code, 'COMMAND_INTERRUPTED');
  } finally { await target.close(); }
});

test('审核历史仅在直接消息交接时更新，跨轮保留最近四条并去重重放', async () => {
  const target = await harness();
  const direct = { directUser: true };
  const service = target.commandService;
  try {
    await service.send(send('internal', '转述'));
    assert.deepEqual(service.currentReviewIntent(), []);
    for (const text of ['旧消息', '排查', '查日志', '继续', '继续查']) {
      const command = send(`user-${text}`, text);
      await service.send(command, direct);
      await service.send(command, direct);
    }
    const history = service.currentReviewIntent();
    assert.deepEqual(history.map(item => item.text), ['排查', '查日志', '继续', '继续查']);
    assert.ok(history.every(item => Number.isFinite(Date.parse(item.at))));
  } finally { await target.close(); }
});

test('steer 和 followUp 在交接时立即并入原话，同文追加保留各自身份', async () => {
  const barrier = deferred<void>();
  const target = await harness(0, undefined, { promptCompletionBarrier: barrier.promise });
  const service = target.commandService;
  const direct = { directUser: true };
  const processing = waitForEvents(target.eventStream, 1, event => event.type === 'assistant.run.processing');
  const prompt = service.send(send('start', '查日志'), direct);
  try {
    await processing;
    const before = service.currentReviewIntent();
    await service.send(send('one', '别查 B', 'steer'), direct);
    await service.send(send('two', '别查 B', 'followUp'), direct);
    assert.deepEqual(before.map(item => item.text), ['查日志']);
    assert.deepEqual(service.currentReviewIntent().map(({ commandId, text }) => [commandId, text]),
      [['start', '查日志'], ['one', '别查 B'], ['two', '别查 B']]);
  } finally {
    barrier.resolve();
    await prompt;
    await target.close();
  }
});
