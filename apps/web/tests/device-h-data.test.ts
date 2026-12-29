import assert from 'node:assert/strict';
import test from 'node:test';
import type { AssistantPublicEvent, AssistantSessionPageResponse, DeviceSession } from '@multivac/contracts';
import { RunReader } from '../src/app/device/chat-run-reader.js';
import { DeviceSessionsStore } from '../src/data/device-sessions.js';
import type { GlobalEventRouter } from '../src/features/events/event-router.js';

const settle = () => new Promise(resolve => setImmediate(resolve));

function page(cursor: string, patch: object = {}): AssistantSessionPageResponse {
  return {
    messages: [], toolExecutions: [], runTraces: [], commandAnchors: [], hasMore: false, nextBefore: null, eventCursor: cursor, ...patch,
  } as unknown as AssistantSessionPageResponse;
}

type Handlers = Parameters<GlobalEventRouter['open']>[1];

function fakeEvents() {
  const log: string[] = [];
  let handlers: Handlers | null = null;
  const events = {
    open(id: string, next: Handlers) {
      log.push(`open:${id}`);
      handlers = next;
      return { ready: (cursor: number) => log.push(`ready:${cursor}`), close: () => log.push('close') };
    },
  } as unknown as Pick<GlobalEventRouter, 'open'>;
  return { log, events, handlers: () => handlers! };
}

test('会话列表同时只有一个读取，内容不变时不通知', async () => {
  let reads = 0;
  let notified = 0;
  const store = new DeviceSessionsStore(async () => {
    reads += 1;
    return [{ sessionId: 'a', title: 'A' } as DeviceSession];
  });
  store.subscribe(() => { notified += 1; });

  await Promise.all([store.refresh(), store.refresh()]);
  assert.equal(reads, 1);
  assert.equal(notified, 1);

  await store.refresh();
  assert.equal(reads, 2);
  assert.equal(notified, 1);
});

test('列表读取失败时保留已有会话', async () => {
  let fail = false;
  const store = new DeviceSessionsStore(async () => {
    if (fail) throw new Error('未连接');
    return [{ sessionId: 'a', title: 'A' } as DeviceSession];
  });
  await store.refresh();
  fail = true;
  await store.refresh();
  assert.equal(store.snapshot().sessions?.length, 1);
  assert.equal(store.snapshot().error, '未连接');
});

test('任务过程先接入事件再读取，并从快照位置接续', async () => {
  const { log, events } = fakeEvents();
  const reader = new RunReader('run', events, async () => { log.push('read'); return page('12'); });
  reader.start();
  await settle();
  assert.deepEqual(log, ['open:run', 'read', 'ready:12']);
  assert.equal(reader.snapshot().status, 'ready');

  reader.close();
  assert.equal(log.at(-1), 'close');
});

test('任务过程忽略快照已包含的事件，正文变化合并补读', async () => {
  const { events, handlers } = fakeEvents();
  let reads = 0;
  const reader = new RunReader('run', events, async () => page(String(10 + reads++)));
  reader.start();
  await settle();

  const changed = (cursor: string) => ({
    type: 'assistant.message.changed', cursor, commandId: null, data: { role: 'assistant' },
  }) as unknown as AssistantPublicEvent;
  handlers().deliver(changed('10'));
  await settle();
  assert.equal(reads, 1);

  handlers().deliver(changed('11'));
  handlers().deliver(changed('12'));
  handlers().deliver(changed('13'));
  await settle();
  assert.equal(reads, 3);
});

test('任务过程首次失败可以重试，离开后不再写入状态', async () => {
  const { events } = fakeEvents();
  let fail = true;
  const reader = new RunReader('run', events, async () => {
    if (fail) throw new Error('读取失败');
    return page('1');
  });
  reader.start();
  await settle();
  assert.equal(reader.snapshot().status, 'error');
  assert.equal(reader.snapshot().error, '读取失败');

  fail = false;
  reader.start();
  await settle();
  assert.equal(reader.snapshot().status, 'ready');

  reader.start();
  reader.close();
  fail = true;
  await settle();
  assert.equal(reader.snapshot().error, '');
});
