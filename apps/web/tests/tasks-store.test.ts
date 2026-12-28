import assert from 'node:assert/strict';
import test from 'node:test';
import type { Task } from '@multivac/contracts';
import { TasksStore } from '../src/features/tasks/tasks-provider.js';

function task(taskId: string, overrides: Partial<Task> = {}): Task {
  return { taskId, title: taskId, goal: '目标', scope: '', projectId: null, groupId: null, parentTaskId: null,
    dependencyIds: [], priority: 'medium', acceptance: true, acceptanceCriteria: '', revision: 1,
    status: 'idle', sessionId: null, currentRunId: null, reason: '', nextStep: '', createdAt: '', updatedAt: '', completedAt: null, ...overrides };
}
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

test('删除推送清除选中，迟到列表、旧回执和重复删除不能使任务重新出现', async (t) => {
  let resolve!: (value: Response) => void;
  const other = task('b');
  let requests = 0;
  t.mock.method(globalThis, 'fetch', (url: string) => url.includes('statuses=') || url.includes('ids=') ? Promise.resolve(response({ tasks: [], total: 0, nextOffset: null })) : ++requests === 1
    ? new Promise<Response>((done) => { resolve = done; })
    : Promise.resolve(response({ tasks: [other], total: 1, nextOffset: null })));
  const store = new TasksStore();
  const original = task('a');
  store.apply(original);
  store.select('a');
  const pending = store.refresh();
  store.apply(task('a', { revision: 2, deletedAt: '2026-10-01T00:00:00Z' }));
  const settled = new Promise<void>((done) => {
    const stop = store.subscribe(() => { if (!store.snapshot().loading) { stop(); done(); } });
  });
  resolve(response({ tasks: [original, other], total: 2, nextOffset: null }));
  await Promise.all([pending, settled]);
  assert.deepEqual(store.snapshot().pages.unfinished.ids, [other.taskId]);
  await new Promise(resolve => setImmediate(resolve));
  store.apply(original);
  store.apply(task('a', { revision: 2, deletedAt: '2026-10-01T00:00:00Z' }));
  store.select('a');
  assert.deepEqual(store.snapshot().tasks, [other]);
  assert.equal(store.snapshot().selected, null);
  assert.equal(store.snapshot().pages.unfinished.total, 1);
  assert.equal(requests, 2);
  assert.equal(store.snapshot().loading, false);
});

test('重连补齐错过的删除；分页外的选中对象仍保留', async (t) => {
  let deleted = false;
  const a = task('a');
  const b = task('b');
  t.mock.method(globalThis, 'fetch', async (url: string) => url.includes('statuses=') ? response({ tasks: [], total: 0, nextOffset: null }) : url.includes('?')
    ? response({ tasks: [b], total: deleted ? 1 : 2, nextOffset: deleted ? null : 1 })
    : deleted ? response({ error: { code: 'NOT_FOUND', message: '任务已删除。' } }, 404)
      : response({ task: a, events: [], children: [], totalChildren: 0, nextEventBefore: null }));
  const store = new TasksStore();
  store.apply(a);
  store.select(a.taskId);
  await store.refresh();
  assert.equal(store.snapshot().selected, 'a');
  assert.deepEqual(new Set(store.snapshot().tasks.map((item) => item.taskId)), new Set(['b', 'a']));
  assert.deepEqual(store.snapshot().pages.unfinished.ids, ['b', 'a']);
  deleted = true;
  await store.refresh();
  assert.equal(store.snapshot().selected, null);
  assert.deepEqual(store.snapshot().tasks.map((item) => item.taskId), ['b']);
  assert.equal(store.snapshot().pages.unfinished.total, 1);
});

test('筛选向服务端传递完整查询，旧响应不覆盖新筛选，其他对象仍在共享缓存', async (t) => {
  const a = task('a');
  const b = task('b', { status: 'failed' });
  const urls: URL[] = [];
  let stale!: (value: Response) => void;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.includes('statuses=')) return response({ tasks: [], total: 0, nextOffset: null });
    const parsed = new URL(url, 'http://localhost'); urls.push(parsed);
    if (!parsed.search) return response({ task: a, events: [], children: [], totalChildren: 0, nextEventBefore: null });
    if (parsed.searchParams.get('query') === '迟到') return new Promise<Response>((done) => { stale = done; });
    return response({ tasks: parsed.searchParams.has('query') ? [b] : [a, b], total: parsed.searchParams.has('query') ? 1 : 2, nextOffset: null });
  });
  const store = new TasksStore();
  await store.refresh();
  store.select('a');
  store.setFilter({ query: '迟到' });
  store.setFilter({ query: 'b', projectId: 'daily', viewStatus: 'waiting' });
  await new Promise<void>((done) => {
    const stop = store.subscribe(() => { if (!store.snapshot().loading) { stop(); done(); } });
  });
  stale(response({ tasks: [a], total: 999, nextOffset: 100 }));
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(store.snapshot().pages.unfinished.ids, ['b']);
  assert.equal(store.snapshot().pages.unfinished.total, 1);
  assert.equal(store.snapshot().pages.unfinished.nextOffset, null);
  assert.equal(store.snapshot().selected, 'a', '筛选只决定列表成员，不收起已打开的详情');
  assert.deepEqual(new Set(store.snapshot().tasks.map((task) => task.taskId)), new Set(['a', 'b']));
  const query = urls.find((url) => url.searchParams.get('query') === 'b')!.searchParams;
  assert.equal(query.get('projectId'), 'daily');
  assert.equal(query.get('viewStatus'), 'waiting');
  assert.equal(query.get('offset'), '0');
});

test('加载第二页后实时重读保持已读页，使用服务端排序并保留分页外选中对象', async (t) => {
  const records = Array.from({ length: 200 }, (_, i) => task(`task-${i}`));
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.includes('statuses=')) return response({ tasks: [], total: 0, nextOffset: null });
    const parsed = new URL(url, 'http://localhost');
    if (!parsed.search) return response({ task: records.at(-1), events: [], children: [], totalChildren: 0, nextEventBefore: null });
    const offset = Number(parsed.searchParams.get('offset'));
    return response({ tasks: records.slice(offset, offset + 100), total: records.length, nextOffset: offset + 100 < records.length ? offset + 100 : null });
  });
  const store = new TasksStore();
  await store.refresh(); await store.refresh({ more: 'unfinished' });
  store.select('task-199');
  records.unshift(task('new'));
  store.apply(records[0]!);
  await store.refresh();
  assert.equal(store.snapshot().pages.unfinished.ids.length, 201);
  assert.equal(store.snapshot().pages.unfinished.ids[0], 'new');
  assert.equal(store.snapshot().pages.unfinished.ids.at(-1), 'task-199');
  assert.equal(store.snapshot().selected, 'task-199');
  assert.equal(store.snapshot().pages.unfinished.nextOffset, 200);
  assert.equal(store.snapshot().pages.unfinished.total, 201);
});

test('核对分页外选中对象期间收到的推送，不被先前列表响应覆盖', async (t) => {
  const a = task('a');
  const b = task('b');
  let ready!: () => void;
  let resolve!: (value: Response) => void;
  const entered = new Promise<void>((done) => { ready = done; });
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.includes('statuses=')) return response({ tasks: [], total: 0, nextOffset: null });
    if (url.includes('?')) return response({ tasks: [b], total: 2, nextOffset: 1 });
    ready(); return new Promise<Response>((done) => { resolve = done; });
  });
  const store = new TasksStore();
  store.apply(a); store.select('a');
  const pending = store.refresh();
  await entered;
  store.apply(task('b', { revision: 2, status: 'running', reason: '已经真实开始' }));
  resolve(response({ task: a, events: [], children: [], totalChildren: 0, nextEventBefore: null }));
  await pending;
  const latest = store.snapshot().tasks.find((task) => task.taskId === 'b')!;
  assert.equal(latest.revision, 2);
  assert.equal(latest.status, 'running');
  assert.equal(latest.reason, '已经真实开始');
});

test('重连核对旧选中对象时切到另一任务，不丢失新的选中与详情缓存', async (t) => {
  const a = task('a');
  const b = task('b');
  const c = task('c');
  let ready!: () => void;
  let resolve!: (value: Response) => void;
  const entered = new Promise<void>((done) => { ready = done; });
  const detail = (value: Task) => response({ task: value, events: [], children: [], totalChildren: 0, nextEventBefore: null });
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.includes('statuses=')) return response({ tasks: [], total: 0, nextOffset: null });
    if (url.includes('?')) return response({ tasks: [b], total: 3, nextOffset: 1 });
    if (url.endsWith('/c')) return detail(c);
    ready(); return new Promise<Response>((done) => { resolve = done; });
  });
  const store = new TasksStore();
  store.apply(a); store.apply(c); store.select('a');
  const pending = store.refresh({ resetCache: true });
  await entered;
  store.select('c');
  resolve(detail(a));
  await pending;
  assert.equal(store.snapshot().selected, 'c');
  assert.deepEqual(store.snapshot().pages.unfinished.ids, ['b', 'c']);
  assert.deepEqual(new Set(store.snapshot().tasks.map((task) => task.taskId)), new Set(['b', 'c']));
});

test('未完成与已结束各自翻页，失败保留窗口，重试和刷新不丢页', async (t) => {
  const unfinished = Array.from({ length: 205 }, (_, i) => task(`u${i}`));
  const finished = Array.from({ length: 105 }, (_, i) => task(`f${i}`, { status: i % 2 ? 'done' : 'cancelled' }));
  let fail = true;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const params = new URL(url, 'http://localhost').searchParams;
    const records = params.get('viewStatus') === 'unfinished' ? unfinished : params.get('statuses') === 'done,cancelled' ? finished : [];
    const offset = Number(params.get('offset'));
    if (records === finished && offset === 100 && fail) throw new Error('断线');
    return response({ tasks: records.slice(offset, offset + 100), total: records.length, nextOffset: offset + 100 < records.length ? offset + 100 : null });
  });
  const store = new TasksStore();
  await store.refresh();
  const initial = store.snapshot().pages;
  assert.equal(initial.unfinished.total, 205);
  assert.equal(initial.finished.total, 105);
  await store.refresh({ more: 'finished' });
  assert.equal(store.snapshot().error, '断线');
  assert.deepEqual(store.snapshot().pages, initial);
  fail = false;
  await store.refresh({ more: 'finished' });
  assert.equal(store.snapshot().error, '');
  assert.equal(store.snapshot().pages.finished.nextOffset, null);
  assert.equal(store.snapshot().pages.unfinished.nextOffset, 100);
  await store.refresh({ more: 'unfinished' });
  await store.refresh();
  assert.deepEqual(store.snapshot().pages.finished.ids, finished.map(item => item.taskId));
  assert.deepEqual(store.snapshot().pages.unfinished.ids, unfinished.slice(0, 200).map(item => item.taskId));
  assert.equal(store.snapshot().pages.unfinished.nextOffset, 200);
});

test('两侧仍有下一页时，状态转换、新建和删除分别调整成员、总数与偏移', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: string) => response({
    tasks: url.includes('statuses=') ? [task('f', { status: 'done' })] : [task('u')], total: 3, nextOffset: 1,
  }));
  const store = new TasksStore(); await store.refresh();
  const counts = () => Object.values(store.snapshot().pages).map(page => [page.total, page.nextOffset, page.ids]);
  store.apply(task('u', { revision: 2, status: 'cancelled' }), true);
  assert.deepEqual(counts(), [[2, 0, []], [4, 2, ['u', 'f']]]);
  store.apply(task('u', { revision: 3 }), true);
  store.apply(task('new'), true);
  assert.deepEqual(counts(), [[4, 2, ['new', 'u']], [3, 1, ['f']]]);
  store.apply(task('f', { status: 'done', revision: 2, deletedAt: '2026-10-01T00:00:00Z' }), true);
  assert.deepEqual(counts(), [[4, 2, ['new', 'u']], [2, 0, []]]);
});

test('打开分页外已缓存任务不挤占偏移，后续分页和删除按实际窗口计算', async (t) => {
  const store = new TasksStore();
  const records = [task('a'), task('b'), task('c'), task('d')];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/d')) return response({ task: records[3], events: [], children: [], totalChildren: 0, nextEventBefore: null });
    const query = new URL(url, 'http://localhost').searchParams;
    if (query.has('statuses')) return response({ tasks: [], total: 0, nextOffset: null });
    const offset = Number(query.get('offset'));
    return response({ tasks: records.slice(offset, offset + 1), total: 4, nextOffset: offset + 1 });
  });
  await store.refresh();
  await store.load('d');
  await store.open('d');
  assert.equal(store.snapshot().pages.unfinished.nextOffset, 1);
  assert.deepEqual(store.snapshot().pages.unfinished.ids, ['a', 'd']);
  await store.refresh({ more: 'unfinished' });
  assert.deepEqual(store.snapshot().pages.unfinished.ids, ['a', 'b', 'd']);
  store.apply(task('d', { revision: 2, deletedAt: '2026-10-01T00:00:00Z' }), true);
  assert.equal(store.snapshot().pages.unfinished.nextOffset, 2);
  assert.equal(store.snapshot().pages.unfinished.total, 3);
  store.apply(task('c', { revision: 2, deletedAt: '2026-10-01T00:00:00Z' }), true);
  assert.equal(store.snapshot().pages.unfinished.nextOffset, null);
  assert.equal(store.snapshot().pages.unfinished.total, 2);
});

test('并行读取期间跨范围事件使旧分页失效，不能把已结束的任务退回未完成', async (t) => {
  const old = task('moving');
  const moved = task('moving', { revision: 2, status: 'done' });
  let release!: () => void;
  let changed = false;
  const pending = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const query = new URL(url, 'http://localhost').searchParams;
    const tasks = query.has('ids') ? [moved] : query.has('statuses') === changed ? [changed ? moved : old] : [];
    if (!changed) await pending;
    return response({ tasks, total: tasks.length, nextOffset: null });
  });
  const store = new TasksStore();
  store.apply(old);
  const read = store.refresh();
  changed = true;
  store.apply(moved, true);
  store.reconcile();
  const snapshots: ReturnType<typeof store.snapshot>[] = [];
  const stop = store.subscribe(() => snapshots.push(store.snapshot()));
  release(); await read;
  await new Promise(resolve => setImmediate(resolve));
  stop();
  for (const { pages } of snapshots) {
    assert.deepEqual(pages.unfinished.ids, []);
    assert.deepEqual(pages.finished.ids, ['moving']);
  }
  assert.equal(store.snapshot().error, '');
  assert.equal(store.snapshot().pages.finished.total, 1);
});

for (const action of ['首次加载', '切换筛选', '加载更多']) {
  test(`持续收到任务变更时${action}无需等事件停止即可发布结果`, async (t) => {
    const store = new TasksStore();
    const records = Array.from({ length: 150 }, (_, i) => task(i < 100 ? `old-${i}` : `target-${i}`));
    let events = 0;
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      const params = new URL(url, 'http://localhost').searchParams;
      const offset = Number(params.get('offset'));
      const rows = params.has('statuses') || params.has('ids') ? [] : records.filter(item => item.title.includes(params.get('query') ?? ''));
      const result = response({ tasks: rows.slice(offset, offset + 100), total: rows.length, nextOffset: offset + 100 < rows.length ? offset + 100 : null });
      if (rows.length && events > 0) {
        events--;
        records[0] = task('old-0', { revision: records[0]!.revision + 1 });
        store.apply(records[0], true);
        store.reconcile();
      }
      return result;
    });
    if (action !== '首次加载') await store.refresh();
    const published: number[] = [];
    store.subscribe(() => {
      const { loading, pages } = store.snapshot();
      if (!loading) published.push(pages.unfinished.ids.length);
    });
    events = 4;
    if (action === '首次加载') store.ensure();
    else if (action === '切换筛选') store.setFilter({ query: 'target' });
    else void store.refresh({ more: 'unfinished' });
    await new Promise(resolve => setImmediate(resolve));
    const expected = action === '首次加载' ? 100 : action === '切换筛选' ? 50 : 150;
    assert.equal(published[0], expected);
    assert.equal(events, 0);
    assert.deepEqual(store.snapshot().pages.unfinished.ids, records.slice(action === '切换筛选' ? 100 : 0, action === '首次加载' ? 100 : 150).map(item => item.taskId));
  });
}

test('并行响应含同一任务的不同版本时，首次发布即按最新状态去重并合并筛选变更', async (t) => {
  const store = new TasksStore();
  const old = task('match-moving');
  const moved = task(old.taskId, { revision: 2, status: 'done' });
  const hidden = task('match-hidden');
  const added = task('match-new');
  const stable = task('match-stable');
  let first = true;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const params = new URL(url, 'http://localhost').searchParams;
    const tasks = params.has('ids') ? [] : params.has('statuses') ? [moved] : first ? [old, hidden, stable] : [added, stable];
    first = false;
    return response({ tasks, total: tasks.length, nextOffset: null });
  });
  const published: ReturnType<typeof store.snapshot>[] = [];
  store.subscribe(() => { if (!store.snapshot().loading) published.push(store.snapshot()); });
  store.setFilter({ query: 'match' });
  store.apply(moved, true);
  store.apply({ ...hidden, revision: 2, title: 'hidden' }, true);
  store.apply(added, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(published.length);
  for (const { pages, tasks } of published) {
    assert.deepEqual([...pages.unfinished.ids].sort(), [added.taskId, stable.taskId]);
    assert.deepEqual(pages.finished.ids, [moved.taskId]);
    assert.deepEqual(tasks.filter(item => item.taskId === old.taskId), [moved]);
  }
});
