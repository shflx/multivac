import assert from 'node:assert/strict';
import test from 'node:test';
import { NavigationHistory, type Location } from '../src/app/navigation-history.js';
import { historyKey, HorizontalGesture, serialSwipes } from '../src/app/history-input.js';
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

const open = () => false;

test('手势：过线后保持确认，停住不提交，抬手只提交一次', () => {
  const gesture = new HorizontalGesture();
  assert.equal(gesture.feed(-100, 0, false, open), null);
  gesture.begin();
  assert.equal(gesture.progress, 1);
  assert.equal(gesture.end(), -1);
  assert.equal(gesture.progress, 0);
  assert.equal(gesture.end(), null);
  assert.equal(gesture.feed(-200, 0, true, open), null);
});

test('手势：划回降低进度，抬手取消，也可以重新过线', () => {
  for (const resume of [true, false]) {
    const gesture = new HorizontalGesture();
    gesture.begin();
    gesture.feed(110, 1, false, open);
    gesture.feed(-62, 0, false, open);
    assert.equal(gesture.progress, 0.5);
    assert.equal(gesture.step, 1);
    if (resume) gesture.feed(50, 0, false, open);
    assert.equal(gesture.end(), resume ? 1 : null);
  }
});

test('手势：实机连划的两段手指位移，惯性与结束信号不重复提交', () => {
  const gesture = new HorizontalGesture();
  for (const deltas of [[-3, -10, -21, -29, -34, -35, -23, -23], [-2, -8, -20, -36, -40, -40, -33]]) {
    gesture.begin();
    for (const x of deltas) assert.equal(gesture.feed(x, 1, false, open), null);
    assert.equal(gesture.feed(-60, 0, true, open), -1);
    assert.equal(gesture.feed(-200, 0, true, open), null);
  }
  assert.equal(gesture.end(), null);
  assert.equal(gesture.feed(80, 0, false, open), null);
  assert.equal(gesture.feed(200, 0, true, open), null);
});

test('手势：斜起手允许纠正，纵向与保留区整串让行', () => {
  const gesture = new HorizontalGesture();
  gesture.begin();
  gesture.feed(0, 4, false, open);
  gesture.feed(-96, 0, false, open);
  assert.equal(gesture.end(), -1);
  for (const reserved of [true, false]) {
    gesture.begin();
    gesture.feed(1, reserved ? 0 : 32, false, () => reserved);
    gesture.feed(130, 0, false, open);
    assert.equal(gesture.end(), null);
  }
});

test('手势：浏览器无法区分惯性时不接管横向滚动', () => {
  const gesture = new HorizontalGesture();
  for (const x of [120, 80, 60, 100]) assert.equal(gesture.feed(x, 0, undefined, open), null);
  assert.equal(gesture.end(), null);
});

test('手势：等待前次回放到达后再退一页，前次取消时放弃排队的手势', async () => {
  for (const cancel of [true, false]) {
    const history = await visited(workspace('a'), tasks);
    const gate = Promise.withResolvers<void>();
    const swipe = serialSwipes(step => history.navigate(step, async (_, request) => {
      request.lock();
      await gate.promise;
      return cancel ? 'cancelled' : 'arrived';
    }));
    const first = swipe(-1);
    const second = swipe(-1);
    gate.resolve();
    assert.equal(await first, !cancel);
    assert.equal(await second, !cancel);
    assert.deepEqual(history.current, cancel ? tasks : home);
  }
});

test('手势：上一笔迟到的结束信号不截断下一笔，惯性尾事件不再欠账', () => {
  for (const x of [120, 4, 0]) {
    const gesture = new HorizontalGesture();
    gesture.begin();
    gesture.feed(x, 0, false, () => x === 0);
    assert.equal(gesture.feed(100, 0, true, open), x === 120 ? 1 : null);
    gesture.feed(-100, 0, false, open);
    assert.equal(gesture.end(), null);
    gesture.begin();
    assert.equal(gesture.end(), -1);
    assert.equal(gesture.feed(-26, 0, true, open), null);
    gesture.begin();
    assert.equal(gesture.feed(-26, 0, true, open), null);
    gesture.feed(100, 0, false, open);
    assert.equal(gesture.end(), 1);
  }
});

test('手势：没有原生结束信号时，上一笔惯性不吞掉下一笔静默结束', () => {
  const gesture = new HorizontalGesture(false);
  gesture.feed(-100, 0, false, open);
  assert.equal(gesture.feed(-40, 0, true, open), -1);
  gesture.feed(100, 0, false, open);
  assert.equal(gesture.end(), 1);
});

test('手势：多次 preventDefault 后，无论有无惯性都不影响下一次慢划', () => {
  for (const momentum of [true, false]) {
    const gesture = new HorizontalGesture();
    for (let i = 0; i < 3; i++) {
      gesture.feed(-100, 0, false, open);
      gesture.cancel();
      assert.equal(gesture.progress, 0);
      if (momentum) assert.equal(gesture.feed(120, 0, true, open), null);
    }
    gesture.feed(100, 0, false, open);
    gesture.begin();
    assert.equal(gesture.end(), 1);
    assert.equal(gesture.end(), null);
  }
});
