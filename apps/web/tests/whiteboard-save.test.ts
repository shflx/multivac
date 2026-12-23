import test from 'node:test';
import assert from 'node:assert/strict';
import { SaveController } from '../src/features/whiteboard/save-controller.js';
import { Rejected, whiteboardApi, type Content } from '../src/data/whiteboard-api.js';
import type { WhiteboardWrite, WhiteboardReceipt } from '@multivac/contracts';
import type { Draft } from '../src/features/whiteboard/draft-store.js';

const content = (background: string): Content => ({ scene: { format: 1, background, elements: [] }, files: {} });
const head = { ...content('#fff'), revision: 0, scope: 'test', updatedAt: null };
function receipt({ commandId, expectedRevision }: WhiteboardWrite): WhiteboardReceipt {
  return { commandId, revision: expectedRevision + 1, updatedAt: '', pointId: null };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
function setup() {
  let disk: Draft | null = null;
  const calls: WhiteboardWrite[] = [];
  const api = {
    read: async () => ({ ...head, revision: 1 }),
    receipt: async (_id: string): Promise<WhiteboardReceipt | null> => null,
    write: async (command: WhiteboardWrite) => { calls.push(command); return receipt(command); },
  };
  const store = { draft: undefined, view: undefined, viewport: async () => {}, persist: async (value: Draft | null) => { disk = value; } };
  return { board: new SaveController(head.scope, head, store, api), api, store, calls, disk: () => disk };
}

test('持续输入五秒触发单飞，旧回执不清除新编辑', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const { board, api, calls, disk } = setup();
  const release = Promise.withResolvers<void>();
  api.write = async command => { calls.push(command); await release.promise; return receipt(command); };
  for (let i = 0; i < 10; i++) { board.edit(content('#111')); t.mock.timers.tick(500); }
  await tick();
  board.edit(content('#222'));
  const done = board.flush();
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(disk()?.scene.background, '#222');
  release.resolve();
  await done;
  assert.deepEqual(calls.map(c => c.expectedRevision), [0, 1]);
  assert.equal(board.draft.scene.background, '#222');
  assert.equal(disk(), null);
});

test('未知结果先查回执，已提交则不重放', async () => {
  const { board, api, calls, disk } = setup();
  api.write = async command => { calls.push(command); throw new Error(); };
  board.edit(content('#333'));
  await board.flush();
  assert.equal(board.sync.tag, 'unknown');
  assert.ok(disk()?.pending);
  api.receipt = async () => receipt(calls[0]!);
  await board.retry();
  assert.equal(board.sync.tag, 'clean');
  assert.equal(calls.length, 1);
});

test('拒绝保留草稿，冲突只允许确认后的替换', async () => {
  const { board, api, calls, disk } = setup();
  const write = api.write;
  api.write = async () => { throw new Rejected('LIMIT', '超限'); };
  board.edit(content('#444'));
  await board.flush();
  assert.ok(disk());
  assert.equal(board.sync.tag, 'failed');
  api.write = async () => { throw new Rejected('REVISION_CONFLICT', '冲突'); };
  await board.retry();
  const state = structuredClone(board.sync.tag);
  assert.equal(state, 'conflict');
  api.write = write;
  await board.destructive({ kind: 'clear' });
  assert.equal(calls.length, 0);
  const sync = Object.assign({}, board.sync);
  if (sync.tag === 'conflict') await board.destructive({ kind: 'replace', ...content('#444') }, sync.latest);
  assert.equal(calls[0]?.kind, 'replace');
});

test('本机写入失败不发送命令，不清空画面', async () => {
  const { board, calls, store } = setup();
  store.persist = async () => { throw new Error(); };
  board.edit(content('#555'));
  await board.destructive({ kind: 'clear' });
  assert.equal(board.localError, true);
  assert.equal(board.draft.scene.background, '#555');
  assert.equal(calls.length, 0);
});

test('平移合并本机写入，切走刷最新视野，不提交内容', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { board, calls, store } = setup();
  const views: number[] = [];
  Object.assign(store, { viewport: async ({ scrollX }: { scrollX: number }) => { views.push(scrollX); } });
  for (const scrollX of [10, 20]) board.viewport({ scrollX, scrollY: 0, zoom: 1 });
  t.mock.timers.tick(300);
  board.viewport({ scrollX: 30, scrollY: 0, zoom: 1 });
  await board.flush();
  t.mock.timers.tick(300);
  assert.deepEqual(views, [20, 30]);
  assert.equal(calls.length, 0);
});

test('同步提示区分网络、超时、权限、数据根与场景拒绝', async () => {
  for (const [error, reason] of [
    [new TypeError('Failed to fetch'), '网络连接失败'],
    [new DOMException('', 'TimeoutError'), '同步超时'],
    [new Rejected('ACCESS_DENIED', '拒绝访问'), '没有白板访问权限'],
    [new Rejected('SCOPE_CHANGED', '数据根变化'), '白板数据根已切换'],
    [new Rejected('INVALID_WHITEBOARD', '引用无效'), '白板格式或引用无效'],
  ] as const) {
    const { board, api, disk } = setup();
    api.write = async () => { throw error; };
    board.edit(content('#666'));
    await board.flush();
    assert.equal(board.sync.tag, error instanceof Rejected ? 'failed' : 'unknown');
    assert.equal('reason' in board.sync && board.sync.reason, reason);
    assert.equal(!!disk()?.pending, !(error instanceof Rejected));
  }
});

test('恢复连接刷新时核对未决回执，无回执不自动重发，已提交则恢复已保存', async () => {
  const { board, api, calls, disk } = setup();
  api.write = async command => { calls.push(command); throw new TypeError('Failed to fetch'); };
  api.read = async () => head;
  board.edit(content('#777'));
  await board.flush();
  await board.refresh();
  assert.equal(board.sync.tag, 'unknown');
  assert.ok(disk()?.pending);
  api.receipt = async () => receipt(calls[0]!);
  await board.refresh();
  assert.equal(board.sync.tag, 'clean');
  assert.equal(calls.length, 1);
  assert.equal(disk(), null);
});

test('服务错误与无法核对的成功响应都保留未决请求', async t => {
  const failure = JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: '错误' } });
  for (const [status, body, reason] of [[503, failure, '服务错误'], [502, 'bad gateway', '服务错误'], [200, '{}', '未能同步']] as const) {
    const { board, api, disk } = setup();
    api.write = command => whiteboardApi.write(command, {});
    const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(body, { status }));
    board.edit(content('#888'));
    await board.flush();
    fetch.mock.restore();
    assert.equal(board.sync.tag, 'unknown');
    assert.equal('reason' in board.sync && board.sync.reason, reason);
    assert.ok(disk()?.pending);
  }
});

async function lostResponse() {
  const context = setup();
  const { board, api, calls } = context;
  const write = api.write;
  api.write = async command => { calls.push(command); throw new TypeError('Failed to fetch'); };
  board.edit(content('#999'));
  await board.flush();
  api.write = write;
  return context;
}

test('并发刷新只核对一次，核对期间的新编辑按确认后的版本继续提交', async () => {
  const { board, api, calls, disk } = await lostResponse();
  const release = Promise.withResolvers<void>();
  const checked: string[] = [];
  api.receipt = async id => { checked.push(id); await release.promise; return receipt(calls[0]!); };
  const done = Promise.all([board.refresh(), board.refresh()]);
  await tick();
  board.edit(content('#aaa'));
  release.resolve();
  await done;
  assert.deepEqual(checked, [calls[0]!.commandId]);
  assert.deepEqual(calls.map(c => c.expectedRevision), [0, 1]);
  assert.equal(calls[1]?.kind === 'save' && calls[1].scene.background, '#aaa');
  assert.equal(board.sync.tag, 'clean');
  assert.equal(disk(), null);
});

test('刷新发现远端已变且仍无回执，保留本机内容进入冲突', async () => {
  const { board, calls, disk } = await lostResponse();
  await board.refresh();
  assert.equal(board.sync.tag, 'conflict');
  assert.equal(disk()?.pending, null);
  assert.equal(disk()?.scene.background, '#999');
  assert.equal(calls.length, 1);
});

test('核对回执再次失败时保留未决请求和草稿', async () => {
  const { board, api, disk } = await lostResponse();
  const before = disk();
  api.receipt = async () => { throw new DOMException('', 'TimeoutError'); };
  await board.refresh();
  assert.equal(board.sync.tag, 'unknown');
  assert.equal('reason' in board.sync && board.sync.reason, '同步超时');
  assert.deepEqual(disk(), before);
});
