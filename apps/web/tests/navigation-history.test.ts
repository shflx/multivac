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

const open = () => false;
const closed = () => true;

test('手势：滚动、纵向及反向序列整串让行，横向提示后只触发一次，惯性期反向即可再触发', () => {
  const gesture = new HorizontalGesture();
  assert.equal(gesture.feed(0, 70, 0, closed), 'ignore');
  assert.equal(gesture.feed(30, 120, 0, open), 'ignore');
  assert.equal(gesture.feed(400, 70, 80, open), 'ignore');
  assert.equal(gesture.feed(430, 120, 0, open), 'ignore');
  assert.equal(gesture.feed(800, 60, 2, open), 'hint');
  assert.equal(gesture.feed(830, -120, 0, open), 'ignore');
  assert.equal(gesture.feed(1200, -40, 1, open), 'hint');
  assert.equal(gesture.feed(1230, -60, 0, open), 'go');
  // 触发后手指仍在加速：幅度增大属于同一次滑动，吞掉而不再触发。
  assert.equal(gesture.feed(1260, -140, 0, open), 'settle');
  assert.equal(gesture.feed(1600, 100, 0, open), 'go');
});

test('手势：保留区只在开启新一串时检查', () => {
  const gesture = new HorizontalGesture();
  let checks = 0;
  const reserved = () => (checks++, false);
  assert.equal(gesture.feed(0, -40, 0, reserved), 'hint');
  assert.equal(gesture.feed(16, -40, 0, reserved), 'hint');
  assert.equal(gesture.feed(32, -40, 0, reserved), 'go');
  assert.equal(gesture.feed(48, -30, 0, reserved), 'settle');
  assert.equal(checks, 1);
});

for (const pause of [260, 320]) {
  test(`手势：触发后惯性停顿 ${pause}ms 再出现的递减惯性不会再次触发`, () => {
    const gesture = new HorizontalGesture();
    assert.equal(gesture.feed(0, -32, 0, open), 'hint');
    assert.equal(gesture.feed(16, -38, 0, open), 'hint');
    assert.equal(gesture.feed(32, -40, 0, open), 'go');
    let time = 32 + pause;
    for (const x of [-32, -26, -21, -14, -9]) {
      assert.equal(gesture.feed(time, x, 0, open), 'settle');
      time += 16;
    }
  });
}

test('手势：触发后约 120ms 明确反向滑动立即生效，微小回摆仍被吞掉', () => {
  const gesture = new HorizontalGesture();
  assert.equal(gesture.feed(0, -110, 0, open), 'go');
  assert.equal(gesture.feed(60, 3, 0, open), 'settle');
  assert.equal(gesture.feed(120, 110, 0, open), 'go');
});

test('手势：同向连续滚动中的多次回升和尖峰不再触发，静默后可再次同向导航', () => {
  const gesture = new HorizontalGesture();
  assert.equal(gesture.feed(0, -50, 0, open), 'hint');
  assert.equal(gesture.feed(16, -50, 0, open), 'go');
  let time = 16;
  for (const x of [-40, -26, -18, -22, -40, -60, -10, -130, -5, -100]) {
    time += 16;
    assert.equal(gesture.feed(time, x, 0, open), 'settle');
  }
  assert.equal(gesture.feed(time + 560, -100, 0, open), 'settle');
  assert.equal(gesture.feed(time + 560 + 561, -100, 0, open), 'go');
});

test('手势：消退期纵向事件交还浏览器，横向静默超过上限后重新识别', () => {
  const gesture = new HorizontalGesture();
  assert.equal(gesture.feed(0, -100, 0, open), 'go');
  assert.equal(gesture.feed(200, -2, 40, open), 'ignore');
  assert.equal(gesture.feed(400, -10, 0, open), 'settle');
  assert.equal(gesture.feed(1000, -30, 0, open), 'hint');
  assert.equal(gesture.feed(1016, 30, 0, open), 'ignore');
  assert.equal(gesture.feed(1032, -100, 0, open), 'ignore');
});
