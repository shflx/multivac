import assert from 'node:assert/strict';
import test from 'node:test';
import { GLOBAL_ASSISTANT_SESSION_ID, type Jump } from '@multivac/contracts';
import { fakeMobileBridge } from '../../../packages/contracts/tests/mobile-fakes.js';
import { DeviceNavigator, handleSystemBack } from '../src/app/device/navigation-state.js';
import { readOptionalTabs, saveOptionalTabs, visibleTabs } from '../src/app/device/preferences.js';
import { beginMobileSession, endMobileSession } from '../src/data/mobile-runtime.js';

const ALL = visibleTabs({ sessions: true, tasks: true });
const task = (id: string) => ({ kind: 'task', id }) as const;

test('底栏三至五栏，顺序固定', () => {
  assert.deepEqual(visibleTabs({ sessions: false, tasks: false }), ['multivac', 'daily', 'inbox']);
  assert.deepEqual(visibleTabs({ sessions: false, tasks: true }), ['multivac', 'tasks', 'daily', 'inbox']);
  assert.deepEqual(ALL, ['multivac', 'sessions', 'tasks', 'daily', 'inbox']);
});

test('底栏选择按配对设备保存，损坏内容回到默认', t => {
  t.after(endMobileSession);
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  };
  beginMobileSession('a', () => storage);
  saveOptionalTabs({ sessions: true, tasks: false });
  assert.deepEqual(readOptionalTabs(), { sessions: true, tasks: false });

  beginMobileSession('b', () => storage);
  assert.deepEqual(readOptionalTabs(), { sessions: false, tasks: false });

  for (const key of data.keys()) data.set(key, '{');
  beginMobileSession('a', () => storage);
  assert.deepEqual(readOptionalTabs(), { sessions: false, tasks: false });
});

test('各栏保留自己的页面；已打开的目标直接弹回', () => {
  const navigator = new DeviceNavigator(ALL);
  navigator.dispatch({ type: 'tab', tab: 'tasks' });
  navigator.dispatch({ type: 'open', target: task('1') });
  navigator.dispatch({ type: 'open', target: { kind: 'work', id: 's' } });
  navigator.dispatch({ type: 'open', target: task('1') });
  assert.deepEqual(navigator.snapshot().stacks.tasks, [task('1')]);

  // 只有日常事项切换栏目，原栏的页面不丢。
  navigator.dispatch({ type: 'open', target: { kind: 'daily', id: 'd' } });
  assert.equal(navigator.snapshot().tab, 'daily');
  assert.deepEqual(navigator.snapshot().stacks.daily, [{ kind: 'daily', id: 'd' }]);
  assert.deepEqual(navigator.snapshot().stacks.tasks, [task('1')]);
});

test('隐藏的栏目不能进入，但其中的对象仍可打开；全局对话回到首页', () => {
  const navigator = new DeviceNavigator(visibleTabs({ sessions: false, tasks: false }));
  assert.equal(navigator.dispatch({ type: 'tab', tab: 'tasks' }), false);

  navigator.dispatch({ type: 'tab', tab: 'inbox' });
  navigator.dispatch({ type: 'open', target: task('1') });
  assert.deepEqual(navigator.snapshot().stacks.inbox, [task('1')]);

  navigator.dispatch({ type: 'open', target: { kind: 'work', id: GLOBAL_ASSISTANT_SESSION_ID } });
  assert.equal(navigator.snapshot().tab, 'multivac');
  assert.deepEqual(navigator.snapshot().stacks.multivac, []);
});

test('在设置中关闭当前栏，停在设置，返回到 Multivac', () => {
  const navigator = new DeviceNavigator(ALL);
  navigator.dispatch({ type: 'tab', tab: 'tasks' });
  navigator.dispatch({ type: 'open', target: task('1') });
  navigator.dispatch({ type: 'open', target: { kind: 'settings' } });
  navigator.dispatch({ type: 'tabs', tabs: visibleTabs({ sessions: true, tasks: false }) });

  const state = navigator.snapshot();
  assert.equal(state.tab, 'multivac');
  assert.deepEqual(state.stacks.multivac, [{ kind: 'settings' }]);
  assert.deepEqual(state.stacks.tasks, []);
  assert.ok(!state.visited.includes('tasks'));

  navigator.dispatch({ type: 'back' });
  assert.deepEqual(navigator.snapshot().stacks.multivac, []);
});

test('通知落在 Inbox，同一通知重投不再导航', () => {
  const navigator = new DeviceNavigator(ALL);
  const reminder: Jump = { eventId: 'e1', target: { kind: 'reminder', notificationId: 'n1' } };
  assert.equal(navigator.dispatch({ type: 'jump', jump: reminder }), true);
  assert.deepEqual(navigator.snapshot().stacks.inbox, [{ kind: 'inbox', id: 'n1' }]);

  navigator.dispatch({ type: 'back' });
  assert.equal(navigator.snapshot().tab, 'inbox');
  assert.equal(navigator.dispatch({ type: 'jump', jump: reminder }), false);
  assert.deepEqual(navigator.snapshot().stacks.inbox, []);

  navigator.dispatch({ type: 'open', target: task('1') });
  navigator.dispatch({ type: 'jump', jump: { eventId: 'e2', target: { kind: 'inbox' } } });
  assert.deepEqual(navigator.snapshot().stacks.inbox, []);
});

test('系统返回依次处理弹层、页面和栏目，只有首页根退到后台', () => {
  let background = 0;
  let overlay = true;
  const { bridge, emit } = fakeMobileBridge('phone', { background: async () => { background++; } });
  const navigator = new DeviceNavigator(ALL);
  navigator.dispatch({ type: 'tab', tab: 'inbox' });
  navigator.dispatch({ type: 'open', target: task('1') });
  const stop = handleSystemBack(bridge, navigator, () => overlay);

  emit({ kind: 'back' });
  assert.equal(navigator.snapshot().stacks.inbox.length, 1);

  overlay = false;
  emit({ kind: 'back' });
  assert.deepEqual([navigator.snapshot().tab, navigator.snapshot().stacks.inbox.length], ['inbox', 0]);
  emit({ kind: 'back' });
  assert.equal(navigator.snapshot().tab, 'multivac');
  assert.equal(background, 0);
  emit({ kind: 'back' });
  assert.equal(background, 1);

  stop();
  emit({ kind: 'back' });
  assert.equal(background, 1);
});
