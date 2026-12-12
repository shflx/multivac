import assert from 'node:assert/strict';
import test from 'node:test';
import { NavigationHistory, type Location } from '../src/app/navigation-history.js';
import { historyKey, HorizontalGesture } from '../src/app/history-input.js';
import { resolveManagementPage } from '../src/app/management-nav.js';

const home: Location = { kind: 'home' };
const tasks: Location = { kind: 'management', id: 'tasks' };
const workspace = (id: string): Location => ({ kind: 'workspace', id });
const arrive = async () => 'arrived' as const;

async function visited(...targets: Location[]) {
  const history = new NavigationHistory(home);
  for (const target of targets) await history.navigate(target, arrive);
  return history;
}

test('只按最终位置去重，回放后重复访问保留前进，新访问截断', async () => {
  const history = await visited(home, workspace('a'), workspace('a'), tasks, workspace('b'));
  await history.navigate(-1, arrive);
  for (const page of ['runs', 'schedules']) await history.navigate({ kind: 'management', id: resolveManagementPage(page) }, arrive);
  assert.deepEqual(history.target(1), workspace('b'));
  assert.deepEqual(history.target(-1), workspace('a'));
  await history.navigate(1, arrive);
  assert.deepEqual(history.current, workspace('b'));
  await history.navigate(-1, arrive);
  await history.navigate(home, arrive);
  assert.equal(history.target(1), undefined);
  assert.deepEqual(history.target(-1), tasks);
});

test('每窗口独立、冷启动仅当前位置、含当前位置最多一百条', async () => {
  const history = await visited(...Array.from({ length: 103 }, (_, index) => workspace(String(index))));
  const other = new NavigationHistory(history.current);
  for (let i = 0; i < 99; i++) assert.equal(await history.navigate(-1, arrive), true);
  assert.deepEqual(history.current, workspace('3'));
  assert.equal(await history.navigate(-1, arrive), false);
  assert.deepEqual(other.current, workspace('102'));
  assert.equal(other.target(-1), undefined);
  assert.equal(other.target(1), undefined);
});

test('取消、忙碌和临时读取失败不移动，永久失效跳过并合并相邻重复项', async () => {
  const history = await visited(tasks, workspace('gone'), tasks);
  assert.equal(await history.navigate(-1, async () => 'cancelled'), false);
  await assert.rejects(history.navigate(-1, async () => { throw Error('离线'); }), /离线/);
  assert.deepEqual(history.current, tasks);
  assert.deepEqual(history.target(-1), workspace('gone'));
  await history.navigate(-1, async target => target.kind === 'workspace' ? 'missing' : 'arrived');
  assert.deepEqual(history.current, home);
  await history.navigate(1, arrive);
  assert.deepEqual(history.current, tasks);
  assert.equal(history.target(1), undefined);
});

test('等待到达期间忽略重复回放，主动访问取代旧读取，独占提交期间不重入', async () => {
  const history = await visited(workspace('a'), tasks);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const stale = history.navigate(-1, async (_, request) => {
    await gate;
    assert.equal(request.lock(), false);
    return 'arrived';
  });
  assert.equal(await history.navigate(-1, arrive), false);
  const accepted = history.navigate(workspace('b'), async (_, request) => {
    assert.equal(request.lock(), true);
    await gate;
    return 'arrived';
  });
  assert.equal(await history.navigate(home, arrive), false);
  assert.deepEqual(history.current, tasks);
  release();
  assert.equal(await stale, false);
  assert.equal(await accepted, true);
  assert.deepEqual(history.current, workspace('b'));
  assert.deepEqual(history.target(-1), tasks);
});

test('快捷键严格区分平台和修饰键', () => {
  const mac = { key: '[', metaKey: true, altKey: false, shiftKey: false, ctrlKey: false };
  const win = { ...mac, key: 'ArrowRight', metaKey: false, altKey: true };
  assert.equal(historyKey(mac, true), -1);
  assert.equal(historyKey(win, false), 1);
  assert.equal(historyKey(win, true), null);
  assert.equal(historyKey(mac, false), null);
  assert.equal(historyKey({ ...win, ctrlKey: true }, false), null);
});

test('手势：滚动、纵向及反向序列整串让行，横向提示后只触发一次，静默后再接受', () => {
  const gesture = new HorizontalGesture();
  assert.equal(gesture.feed(0, 70, 0, true), 'ignore');
  assert.equal(gesture.feed(30, 120, 0, false), 'ignore');
  assert.equal(gesture.feed(400, 70, 80, false), 'ignore');
  assert.equal(gesture.feed(430, 120, 0, false), 'ignore');
  assert.equal(gesture.feed(800, 60, 2, false), 'hint');
  assert.equal(gesture.feed(830, -120, 0, false), 'ignore');
  assert.equal(gesture.feed(1200, -40, 1, false), 'hint');
  assert.equal(gesture.feed(1230, -60, 0, false), 'go');
  assert.equal(gesture.feed(1260, -140, 0, false), 'ignore');
  assert.equal(gesture.feed(1600, 100, 0, false), 'go');
});
