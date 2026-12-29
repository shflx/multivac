import assert from 'node:assert/strict';
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import type { DailyItem, InboxItem, Task } from '@multivac/contracts';
import { changeDaily, convertDaily } from '../src/app/device/daily-model.js';
import { DeviceTasksStore, pendingByTask, taskAction, taskGroup } from '../src/app/device/tasks-model.js';
import { pendingCommandId, settleCommand } from '../src/data/device-business.js';
import { beginMobileSession, endMobileSession, setMobileWritable } from '../src/data/mobile-runtime.js';

const AT = '2026-07-01T08:00:00.000Z';
const task = (patch: Partial<Task> = {}) => ({ taskId: 'task-1', title: '整理资料', status: 'idle', revision: 1, updatedAt: AT, ...patch }) as Task;
const request = (patch: Partial<InboxItem> = {}) => ({ id: 'request-1', kind: 'review', status: 'pending', taskId: 'task-1', title: '请验收', ...patch }) as InboxItem;
const item = (patch: Partial<DailyItem> = {}): DailyItem => ({
  id: 'daily-1', revision: 1, title: '整理资料', date: null, time: null, deadline: null, important: false, projectId: null, source: null,
  position: 0, createdAt: AT, completedAt: null, phase: { state: 'todo' }, ...patch,
} as DailyItem);

interface Call { path: string; method: string; body: Record<string, unknown> }
/** 记录请求并按顺序应答；handler 抛错表示没有收到响应。 */
function mockFetch(t: TestContext, handler: (call: Call) => { status?: number; body: unknown }): Call[] {
  const calls: Call[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const call: Call = { path: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {} };
    calls.push(call);
    const { status = 200, body } = handler(call);
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  });
  return calls;
}
const writes = (calls: Call[]) => calls.filter(call => call.method === 'POST');
const lost = () => { throw new TypeError('Failed to fetch'); };

beforeEach(() => {
  const values = new Map<string, string>();
  const storage = {
    get length() { return values.size; }, clear: () => values.clear(), key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  } satisfies Storage;
  beginMobileSession('device-tasks-test', () => storage);
  setMobileWritable(true);
});
afterEach(() => { endMobileSession(); });

test('待处理请求优先进入「需要你处理」，提醒不算', () => {
  const running = task({ status: 'running' });
  assert.equal(taskGroup(running), 'running');
  assert.equal(taskGroup(running, request({ kind: 'authorization' })), 'attention');
  assert.equal(taskGroup(task({ status: 'done' }), request()), 'done');
  assert.equal(taskGroup(task({ status: 'recovery' })), 'attention');
  assert.equal(pendingByTask([request({ kind: 'notification' })]).size, 0);
  assert.equal(pendingByTask([request({ id: 'answered', status: 'answered' })]).size, 0);
});

test('人工决定只跳原请求，子任务和仅限人工的任务不能启动', () => {
  assert.deepEqual(taskAction(task({ status: 'review' }), request()), { kind: 'inbox', requestId: 'request-1', label: '去验收' });
  assert.equal(taskAction(task({ status: 'review' })).kind, 'none');
  assert.equal(taskAction(task({ status: 'recovery' })).kind, 'none');
  assert.equal(taskAction(task({ humanOnly: true })).kind, 'none');
  assert.deepEqual(taskAction(task({ status: 'waiting', executionTaskId: 'parent-1' })), { kind: 'parent', taskId: 'parent-1' });
  for (const [status, action] of [['idle', 'start'], ['failed', 'start'], ['paused', 'resume'], ['queued', 'pause'], ['running', 'pause'], ['waiting', 'pause']] as const) {
    const next = taskAction(task({ status }));
    assert.equal(next.kind === 'control' && next.action, action, status);
  }
});

test('相同内容的未决写入沿用命令标识，内容变化或结清后换新', () => {
  const first = pendingCommandId('control:task-1', [1, 'start']);
  assert.equal(pendingCommandId('control:task-1', [1, 'start']), first);
  assert.notEqual(pendingCommandId('control:task-1', [2, 'start']), first);
  const second = pendingCommandId('control:task-1', [2, 'start']);
  settleCommand('control:task-1');
  assert.notEqual(pendingCommandId('control:task-1', [2, 'start']), second);
});

test('较旧的任务响应不会覆盖新版本', () => {
  const store = new DeviceTasksStore();
  store.merge([task({ revision: 3, status: 'running' })]);
  store.merge([task({ revision: 2, status: 'idle' })]);
  assert.equal(store.snapshot().tasks['task-1']?.status, 'running');
});

test('控制任务：明确拒绝不进入待核对，结果不明且读不回时禁止再次提交', async t => {
  let mode: 'conflict' | 'lost' = 'conflict';
  const calls = mockFetch(t, call => call.method === 'POST' && mode === 'conflict'
    ? { status: 409, body: { error: { code: 'TASK_CONFLICT', message: '版本已变化' } } } : lost());
  const store = new DeviceTasksStore();
  await store.control(task(), 'start');
  assert.equal(store.snapshot().controls['task-1']?.kind, 'notice');
  assert.equal(writes(calls).length, 1);

  mode = 'lost';
  await store.control(task(), 'start');
  assert.deepEqual(store.snapshot().controls['task-1'], { kind: 'uncertain', revision: 1 });
  await store.control(task(), 'start');
  assert.equal(writes(calls).length, 2);
});

test('离线时不提交任何写入', async t => {
  const calls = mockFetch(t, () => lost());
  setMobileWritable(false);
  await new DeviceTasksStore().control(task(), 'start');
  await assert.rejects(changeDaily(item(), { kind: 'complete', completed: true }));
  await assert.rejects(convertDaily(item(), { projectId: null, title: '整理资料', note: '' }, true));
  assert.equal(calls.length, 0);
});

test('转任务支持不归入项目和说明', async t => {
  const calls = mockFetch(t, () => ({ body: { items: [item({ revision: 2 })], createdTaskId: 'task-1' } }));
  const result = await convertDaily(item(), { projectId: null, title: ' 整理资料 ', note: ' 只看今年 ' }, false);
  assert.deepEqual(result, { taskId: 'task-1', start: 'not-requested' });
  const { commandId, ...body } = writes(calls)[0]!.body;
  assert.ok(commandId);
  assert.deepEqual(body, { kind: 'convert', id: 'daily-1', revision: 1, title: '整理资料', projectId: null, note: '只看今年' });
});

test('创建成功但启动失败时返回已创建的任务，不再次创建', async t => {
  const calls = mockFetch(t, call => call.path.startsWith('/api/daily/convert')
    ? { body: { items: [item({ revision: 2 })], createdTaskId: 'task-1' } } : lost());
  assert.deepEqual(await convertDaily(item(), { projectId: null, title: '整理资料', note: '' }, true), { taskId: 'task-1', start: 'unconfirmed' });
  assert.equal(writes(calls).filter(call => call.path === '/api/daily/convert').length, 1);
});

test('创建响应丢失时先查关联：已创建则沿用，未创建则以原标识重试', async t => {
  let links: { itemId: string; taskId: string }[] = [];
  const calls = mockFetch(t, call => call.path.startsWith('/api/daily/task-links') ? { body: { links } } : lost());
  const form = { projectId: null, title: '整理资料', note: '' };
  await assert.rejects(convertDaily(item(), form, true));
  links = [{ itemId: 'daily-1', taskId: 'task-1' }];
  assert.deepEqual(await convertDaily(item(), form, true), { taskId: 'task-1', start: 'unconfirmed' });
  const [first, second] = writes(calls);
  assert.equal(first!.body['commandId'], second!.body['commandId']);
});
