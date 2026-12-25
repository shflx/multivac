import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { FocusCycle, InboxItem, InboxViewPage } from '@multivac/contracts';
import { TaskRequestsStore } from '../src/features/tasks/task-requests-provider.js';

type Via = 'live' | 'pull';
const minutes = { harvest: 10, focus: 40, rest: 5 };
const cycle = (revision: number, phase: 'harvest' | 'focus' | 'rest' = 'focus'): FocusCycle =>
  ({ revision, lastPulledAt: 0, minutes, phase, startedAt: 0, endsAt: 60_000 });
const item = (id: string, status: InboxItem['status'] = 'pending'): InboxItem => ({ id, kind: 'clarification', revision: 1, status, title: id,
  createdAt: '', updatedAt: '', blocksWork: true, taskId: 'task', sessionId: null, artifactVersionId: null, authorization: null,
  human: { requestId: id, taskId: 'task', runId: null, sessionId: null, kind: 'clarification', revision: 1, status, question: id, artifactVersionId: null,
    authorizationRequestId: null, decision: null, answer: '', reason: '', createdAt: '', updatedAt: '' },
  state: { revision: 0, draft: '', seen: false } });
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const conflict = () => response({ error: { code: 'FOCUS_CONFLICT', message: '循环已变化' } }, 409);
const page = (items: InboxItem[], visible: Record<string, Via>, pull: Partial<InboxViewPage['pull']> = {}): InboxViewPage => ({
  items, total: items.length, pendingCount: Object.keys(visible).length, unseenCount: Object.keys(visible).length, nextOffset: null,
  visible: Object.entries(visible).map(([id, via]) => ({ id, via })), pull: { revision: 1, lastPulledAt: 0, enabled: true, hasUnpulled: false, ...pull } });

/** 可替换的服务端替身：get 决定读取内容，post 记录并回应写入。 */
function server(t: TestContext, initial: InboxViewPage, clock = cycle(1)) {
  const state = { inbox: initial, clock, posts: [] as { url: string; body: Record<string, unknown> }[], reads: 0,
    post: async (_url: string, body: Record<string, unknown>): Promise<Response> => response({ revision: Number(body.revision) + 1 }) };
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') { const body = JSON.parse(String(init.body)); state.posts.push({ url, body }); return state.post(url, body); }
    if (url === '/api/focus-cycle') return response({ cycle: state.clock, serverNow: 1_000 });
    state.reads++;
    return response(state.inbox);
  });
  return state;
}

test('未拉取的请求只进完整事实，不进列表和数字；终态到达立即扣数', async (t) => {
  server(t, page([item('hidden'), item('shown')], { shown: 'live' }, { hasUnpulled: true }));
  const store = new TaskRequestsStore();
  await store.refreshInbox();
  assert.deepEqual(store.snapshot().visiblePending.map(({ id }) => id), ['shown']);
  assert.equal(store.snapshot().items.length, 2);
  assert.equal(store.snapshot().unseenCount, 1);

  store.applyInbox(item('new'));
  assert.equal(store.snapshot().pendingCount, 1, '没有服务端资格的新条目不得自行入列');
  store.applyInbox({ ...item('shown', 'answered'), revision: 2 });
  assert.equal(store.snapshot().pendingCount, 0);
  assert.equal(store.snapshot().unseenCount, 0);
  store.applyInbox(item('shown'));
  assert.equal(store.snapshot().pendingCount, 0, '迟到的待处理快照不得复活');
});

test('首次读取是静默基线；实时到达触发提示，拉取只产生一次条数播报', async (t) => {
  const state = server(t, page([item('old')], { old: 'pull' }));
  const store = new TaskRequestsStore();
  await store.refreshInbox();
  assert.equal(store.snapshot().arrival.seq, 0);
  assert.equal(store.snapshot().pullNotice.seq, 0);

  state.inbox = page([item('old'), item('a'), item('b'), item('live')], { old: 'pull', a: 'pull', b: 'pull', live: 'live' });
  await store.refreshInbox(); await store.refreshInbox();
  assert.deepEqual(store.snapshot().arrival.items.map(({ id }) => id), ['live']);
  assert.equal(store.snapshot().arrival.seq, 1);
  assert.deepEqual(store.snapshot().pullNotice, { seq: 1, added: 2 });
});

test('分页版本不一致时丢弃重读，不发布拼接结果；持续变化有次数上限', async (t) => {
  let reads = 0;
  let changing = false;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    reads++;
    const second = url.includes('offset=100');
    const revision = changing ? reads : reads <= 1 ? 1 : 2;
    return response({ ...page([item(second ? 'b' : 'a')], { [second ? 'b' : 'a']: 'live' }, { revision }), total: 2, pendingCount: 2, unseenCount: 2, nextOffset: second ? null : 100 });
  });
  const store = new TaskRequestsStore();
  await store.refreshInbox();
  assert.equal(reads, 4);
  assert.equal(store.snapshot().pullMeta?.revision, 2);
  assert.equal(store.snapshot().pendingCount, 2);

  changing = true;
  await assert.rejects(store.refreshInbox(), /正在变化/u);
  assert.equal(reads, 10);
  assert.equal(store.snapshot().pendingCount, 2, '失败保留原列表');
});

test('拉取成功后立即重读，重复点击只发送一次', async (t) => {
  const state = server(t, page([item('a')], {}, { hasUnpulled: true }));
  state.post = async () => { state.inbox = page([item('a')], { a: 'pull' }, { revision: 2, lastPulledAt: 9 }); return response({ revision: 2 }); };
  const store = new TaskRequestsStore();
  await store.refreshInbox();
  const first = store.pull();
  assert.equal(store.snapshot().pulling, true);
  assert.equal(await store.pull(), false);
  assert.equal(await first, true);
  assert.deepEqual(state.posts.map(({ url, body }) => [url, body]), [['/api/inbox/pull', { revision: 1 }]]);
  assert.equal(store.snapshot().pulling, false);
  assert.equal(store.snapshot().pullMeta?.lastPulledAt, 9);
  assert.deepEqual(store.snapshot().pullNotice, { seq: 1, added: 1 });
});

test('拉取冲突只重读；失败保留列表与上次时间并可重试', async (t) => {
  const state = server(t, page([item('a')], {}, { hasUnpulled: true, lastPulledAt: 5 }));
  const store = new TaskRequestsStore();
  await store.refreshInbox();
  state.post = async () => { state.inbox = page([item('a')], {}, { revision: 3, hasUnpulled: true, lastPulledAt: 5 }); return conflict(); };
  assert.equal(await store.pull(), false);
  assert.equal(state.posts.length, 1);
  assert.equal(store.snapshot().pullError, '');
  assert.equal(store.snapshot().pullMeta?.revision, 3);

  state.post = async () => { throw new Error('网络不可用'); };
  assert.equal(await store.pull(), false);
  assert.equal(store.snapshot().pullError, '网络不可用');
  assert.equal(store.snapshot().pullMeta?.lastPulledAt, 5);
  assert.equal(store.snapshot().pulling, false);
});

test('连续操作逐个基于上次成功版本提交；冲突后停止排队的操作并读取最新状态', async (t) => {
  const state = server(t, page([], {}));
  const store = new TaskRequestsStore(false, true);
  await store.refreshCycle();
  state.post = async (_url, body) => { state.clock = cycle(Number(body.revision) + 1); return response({ revision: state.clock.revision }); };
  await Promise.all([store.control({ action: 'extend' }), store.control({ action: 'extend' })]);
  assert.deepEqual(state.posts.map(({ body }) => body.revision), [1, 2]);
  assert.equal(store.snapshot().clock?.cycle.revision, 3);

  state.posts.length = 0;
  state.post = async () => { state.clock = cycle(8, 'rest'); return conflict(); };
  await Promise.all([store.control({ action: 'extend' }), store.control({ action: 'extend' })]);
  assert.equal(state.posts.length, 1);
  assert.equal(store.snapshot().clock?.cycle.phase, 'rest');
});

test('较旧的时钟响应不回退状态；静默只在专注和休息时成立', async (t) => {
  const state = server(t, page([], {}, { revision: 4 }), cycle(4, 'focus'));
  const store = new TaskRequestsStore(false, true);
  assert.equal(store.quiet(), true, '时钟未读到前不抢先亮提示');
  await store.refreshCycle();
  assert.equal(store.quiet(), true);
  state.clock = cycle(3, 'harvest');
  await store.refreshCycle();
  assert.equal(store.snapshot().clock?.cycle.revision, 4);
  state.clock = cycle(5, 'harvest');
  await store.refreshCycle();
  assert.equal(store.quiet(), false);
});

test('不读取时钟的入口不请求桌面接口，也不静默', async (t) => {
  const state = server(t, page([], {}));
  const store = new TaskRequestsStore(true);
  await store.refreshCycle();
  await store.control({ action: 'extend' });
  assert.equal(store.snapshot().clock, null);
  assert.equal(store.quiet(), false);
  assert.equal(state.posts.length, 0);
});
