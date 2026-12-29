import assert from 'node:assert/strict';
import test from 'node:test';
import { GLOBAL_ASSISTANT_SESSION_ID as sessionId, type AssistantCommandReceipt, type InboxItem } from '@multivac/contracts';
import { fakeMobileBridge } from '../../../packages/contracts/tests/mobile-fakes.js';
import { getMobileBridge, mobileInboxSelection, readyMobilePage } from '../src/data/mobile-bridge.js';
import { beginMobileSession, endMobileSession, mobileStorage, mobileWritable, onMobileRecovery, recoverMobileSession, setMobileWritable } from '../src/data/mobile-runtime.js';
import { AssistantSessionController, type SessionApi } from '../src/features/assistant/session-controller.js';
import { SessionPersistence, type KeyValueStorage } from '../src/features/assistant/session-persistence.js';
import { GlobalEventRouter } from '../src/features/events/event-router.js';
import { TaskRequestsStore } from '../src/features/tasks/task-requests-provider.js';

function memory(): KeyValueStorage {
  const data = new Map<string, string>();
  return { getItem: key => data.get(key) ?? null, setItem: (key, value) => { data.set(key, value); }, removeItem: key => { data.delete(key); } };
}

const identity = { kind: 'device', authenticated: true } as const;
test('浏览器没有桥；网页版本和设备身份缺一不可', async () => {
  assert.equal(getMobileBridge(), null);
  assert.equal(mobileStorage(), null);
  assert.equal(mobileWritable(), true);
  const { bridge } = fakeMobileBridge('phone', {
    ready: async ({ bridge, webBuild }) => {
      if (bridge !== 2 || webBuild !== 'build-A') throw new Error('INCOMPATIBLE');
      return { scope: 'phone', pending: null, push: 'waiting' };
    },
  });
  assert.throws(() => readyMobilePage(bridge, { ...identity, kind: 'local' }, 'build-A'));
  assert.throws(() => readyMobilePage(bridge, { kind: 'remote', authenticated: false, remoteEnabled: true }, 'build-A'));
  await assert.rejects(readyMobilePage(bridge, identity, 'old'), /INCOMPATIBLE/);
  assert.equal((await readyMobilePage(bridge, identity, 'build-A')).scope, 'phone');
});

test('冷启动提醒锁定历史事项，热点击数量通知清空选中项；取消监听后不再跳转', async () => {
  const { bridge, emit } = fakeMobileBridge('phone', {
    ready: async () => ({ scope: 'phone', push: 'registered', pending: {
      eventId: 'a', target: { kind: 'reminder', notificationId: 'notification:old:1' },
    } }),
  });
  const { pending } = await readyMobilePage(bridge, identity, 'build');
  const selections = [mobileInboxSelection(pending!)];
  const remove = bridge.listen(event => { if (event.kind === 'open') selections.push(mobileInboxSelection(event.jump)); });
  emit({ kind: 'open', jump: { eventId: 'b', target: { kind: 'inbox' } } });
  remove();
  emit({ kind: 'open', jump: pending! });
  assert.deepEqual(selections, [{ selected: 'notification:old:1', detailOpen: true }, { selected: null, detailOpen: false }]);
});

test('存储故障保留本次内存值；补读失败时保持禁止提交，换设备不串稿', async t => {
  t.after(endMobileSession);
  beginMobileSession('a', () => { throw new Error('storage unavailable'); });
  mobileStorage()!.setItem('draft', '字');
  assert.equal(mobileStorage()!.getItem('draft'), '字');
  const off = onMobileRecovery(async () => { throw new Error('未读取'); });
  await assert.rejects(recoverMobileSession(), /未读取/);
  assert.equal(mobileWritable(), false);
  off();
  const storage = memory();
  beginMobileSession('a', () => storage);
  mobileStorage()!.setItem('draft', '旧稿');
  assert.equal(storage.getItem('mv.mobile.v1:a:global-coordinator:draft'), '旧稿');
  beginMobileSession('b', () => storage);
  assert.equal(mobileStorage()!.getItem('draft'), null);
});

function session(api: Pick<SessionApi, 'send' | 'getCommand'>, onPage = () => {}) {
  const unused = async (): Promise<never> => { throw new Error('不应写入'); };
  const controller = new AssistantSessionController({ sessionId,
    events: new GlobalEventRouter({ readRange: unused, onStart() {}, isCursorExpired: () => false }),
    timers: { setTimeout: () => 1, clearTimeout() {} }, createCommandId: () => 'original',
    api: {
      ...api, cancel: unused, decideAuthorization: unused, putPageState: unused,
      listAuthorizations: async () => ({ sessionId, requests: [] }),
      getPageState: async () => ({ draft: '', revision: 1, quote: null, anchorEntryId: null, anchorOffsetPx: 0 }),
      getPage: async () => { onPage(); return { assistantSessionId: sessionId, runtimeSessionId: 'pi', messages: [], hasMore: false, nextBefore: null, cursor: 'c', eventCursor: '1' }; },
    },
  });
  controller.model = { available: true, busy: false, loaded: true };
  controller.start();
  return controller;
}

test('断线仍可编辑；重开先读取原命令的成功回执，不重发、不清新稿', async t => {
  const storage = memory();
  beginMobileSession('a', () => storage);
  t.after(endMobileSession);
  let posts = 0;
  const lookups: string[] = [];
  const api: Pick<SessionApi, 'send' | 'getCommand'> = {
    send: async () => { posts++; return new Promise<AssistantCommandReceipt>(() => {}); },
    getCommand: async (_, commandId) => {
      lookups.push(commandId);
      return { commandId, status: 'terminal', receipt: {
        commandId, assistantSessionId: sessionId, kind: 'send', status: 'terminal', terminalOutcome: 'succeeded', error: null,
        runtimeSessionId: null, runtimeEntryId: null, runtimeTurnRef: null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      } };
    },
  };
  const first = session(api);
  await recoverMobileSession();
  first.updateDraft('旧稿');
  await first.submitDraft();
  assert.equal(posts, 0);
  setMobileWritable(true);
  void first.submitDraft();
  setMobileWritable(false);
  first.updateDraft('新稿');
  assert.equal(new SessionPersistence(sessionId).readMobileDraft()?.pendingCommandId, 'original');
  first.dispose();
  endMobileSession();
  beginMobileSession('a', () => storage);
  const second = session(api);
  await recoverMobileSession('initial');
  assert.equal(second.getState().page.draft, '新稿');
  assert.equal(second.getState().pendingCommand, null);
  assert.equal(posts, 1);
  assert.ok(lookups.includes('original'));
  second.dispose();
});

const reminder: InboxItem = {
  id: 'notification:r1:1', kind: 'notification', revision: 1, status: 'pending', title: '开会', blocksWork: false,
  createdAt: '2026-10-14T07:00:05Z', updatedAt: '2026-10-14T07:00:05Z', taskId: null, sessionId,
  artifactVersionId: null, human: null, authorization: null, state: { revision: 0, draft: '', seen: true },
  notification: { id: 'notification:r1:1', reminderId: 'r1', reminderRevision: 1, revision: 1, text: '开会', scheduledAt: '2026-10-14T07:00:00Z',
    timeZone: 'Asia/Shanghai', localTime: '2026-10-14T15:00:00', sourceSessionId: sessionId, createdAt: '2026-10-14T07:00:05Z', acknowledgedAt: null },
};
for (const committed of [true, false]) test(`决定回包丢失，恢复只读列表和详情：${committed ? '已处理只读' : '未生效须再次手动决定'}`, async t => {
  t.after(endMobileSession);
  const storage = memory();
  beginMobileSession('phone', () => storage);
  let offline = false, posts = 0, details = 0;
  let item = reminder;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posts++;
      if (committed) item = { ...reminder, revision: 2, status: 'answered', notification: { ...reminder.notification!, revision: 2, acknowledgedAt: '2026-10-14T07:01:00Z' } };
      offline = true;
    }
    if (offline) throw new Error('连接断开');
    if (!url.includes('?')) { details++; return Response.json({ item }); }
    return Response.json({ items: [item], total: 1, pendingCount: committed ? 0 : 1, unseenCount: 0, nextOffset: null,
      visible: committed ? [] : [{ id: item.id, via: 'live' }], pull: { revision: 1, lastPulledAt: 0, enabled: true, hasUnpulled: false } });
  });
  const first = new TaskRequestsStore(true);
  first.applyInbox(reminder);
  await first.decideItem(reminder, 'acknowledge', true);
  assert.equal(posts, 0);
  setMobileWritable(true);
  await first.decideItem(reminder, 'acknowledge', true);
  assert.deepEqual(JSON.parse(mobileStorage()!.getItem('inbox-checks')!), [{ id: reminder.id, revision: 1 }]);
  setMobileWritable(false);
  const second = new TaskRequestsStore(true);
  assert.ok(second.snapshot().uncertainDecisions.has(reminder.id));
  offline = false;
  await second.recoverMobile(null);
  assert.equal(details, 1);
  assert.equal(posts, 1);
  assert.equal(second.snapshot().uncertainDecisions.size, 0);
  assert.equal(second.snapshot().items[0]?.status, committed ? 'answered' : 'pending');
  if (!committed) assert.match(second.snapshot().errors[item.id]!, /重新决定/);
  else {
    setMobileWritable(true);
    await second.decideItem(reminder, 'acknowledge', true);
    assert.equal(posts, 1);
  }
});

test('待核对或打开中的事项已不存在时，仍能完成恢复', async t => {
  t.after(endMobileSession);
  const storage = memory();
  beginMobileSession('phone', () => storage);
  mobileStorage()!.setItem('inbox-checks', JSON.stringify([{ id: 'gone', revision: 1 }]));
  t.mock.method(globalThis, 'fetch', async (url: string) => url.includes('?')
    ? Response.json({ items: [], total: 0, pendingCount: 0, unseenCount: 0, nextOffset: null, visible: [],
      pull: { revision: 1, lastPulledAt: 0, enabled: true, hasUnpulled: false } })
    : Response.json({ error: { code: 'NOT_FOUND', message: '不存在' } }, { status: 404 }));
  const store = new TaskRequestsStore(true);
  await store.recoverMobile('opened');
  assert.equal(store.snapshot().uncertainDecisions.size, 0);
  assert.equal(mobileStorage()!.getItem('inbox-checks'), '[]');
});

test('手机恢复只读待处理投影，旧事项离开待处理后不能再决定', async t => {
  beginMobileSession('phone', memory);
  t.after(endMobileSession);
  const store = new TaskRequestsStore(true);
  store.applyInbox(reminder);
  const reads: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    reads.push(url);
    return Response.json({ items: [], total: 0, pendingCount: 0, unseenCount: 0, nextOffset: null, visible: [],
      pull: { revision: 1, lastPulledAt: 0, enabled: true, hasUnpulled: false } });
  });
  await store.recoverMobile(null);
  setMobileWritable(true);
  await store.decideItem(reminder, 'acknowledge', true);
  assert.deepEqual(reads, ['/api/inbox?view=cycle&status=pending&limit=100&offset=0']);
});

test('轮询慢于间隔时，手机不会在请求结束后不断追加整轮读取', async t => {
  beginMobileSession('phone', memory);
  t.after(endMobileSession);
  setMobileWritable(true);
  const store = new TaskRequestsStore(true);
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    reads++;
    return Response.json({ items: [], total: 0, pendingCount: 0, unseenCount: 0, nextOffset: null, visible: [],
      pull: { revision: 1, lastPulledAt: 0, enabled: true, hasUnpulled: false } });
  });
  const first = store.refreshInbox();
  store.pollInbox();
  await first;
  assert.equal(reads, 1);
});

test('仅首次无遗留命令时复用启动快照，断线后必须重新读取', async t => {
  beginMobileSession('phone', memory);
  t.after(endMobileSession);
  let pages = 0;
  const unused = async (): Promise<never> => { throw new Error('不应提交'); };
  const controller = session({ send: unused, getCommand: unused }, () => { pages++; });
  t.after(() => controller.dispose());
  await recoverMobileSession('initial');
  assert.equal(pages, 1);
  await recoverMobileSession('reconnect');
  assert.equal(pages, 2);
});

test('核对超时仍禁止提交，迟到的请求不能打开写入口', async t => {
  beginMobileSession('phone', memory);
  t.after(endMobileSession);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let finish!: () => void;
  onMobileRecovery(() => new Promise<void>(resolve => { finish = resolve; }));
  const recovery = recoverMobileSession('initial');
  t.mock.timers.tick(30_000);
  await assert.rejects(recovery, /核对超时/);
  finish();
  await Promise.resolve();
  assert.equal(mobileWritable(), false);
});
