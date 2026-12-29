import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AccessIdentity, MobileBridge } from '@multivac/contracts';
import { fakeMobileBridge } from '../../../packages/contracts/tests/mobile-fakes.js';
import type { MobileConnection } from '../src/app/mobile-access.js';
import { notifyAccessFailure, readAccessIdentity } from '../src/data/access-api.js';
import { mobileStorage, mobileWritable, onMobileRecovery } from '../src/data/mobile-runtime.js';

const { resolve } = createRequire(import.meta.url);
const webReact = new Map(['react', 'react/jsx-runtime', 'react-dom', 'react-dom/server']
  .map(name => [name, pathToFileURL(resolve(name)).href]));
// 只忽略样式文件，组件本身照常渲染；图标库等上层依赖与界面共用同一份 React，和构建时的去重一致。
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const url = webReact.get(specifier);
    return url ? { url, format: 'commonjs', shortCircuit: true } : nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export {};' };
    return nextLoad(url, context);
  },
});
const { AccessEntry, BrowserNotice } = await import('../src/app/access-entry.js');
const { MobileAccess, startMobileConnection } = await import('../src/app/mobile-access.js');
const { ConnectionStrip } = await import('../src/app/device/shell.js');
const { DeviceTabbar } = await import('../src/app/device/navigation.js');
const { DeviceSettings } = await import('../src/app/device/settings.js');
hooks.deregister();

const device = { kind: 'device', authenticated: true } as const;
const remote = { kind: 'remote', authenticated: false, remoteEnabled: true } as const;
/** 等待读取响应正文、换票和补读这几段异步依次完成。 */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise<void>(resolve => { setImmediate(resolve); });
}

/** 连接逻辑只用到事件和定时器；定时轮询不触发，由用例调用 check。 */
function fakeWindow(): EventTarget {
  const target = Object.assign(new EventTarget(), { setInterval: () => 0, clearInterval() {} });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: target });
  return target;
}

function connect(t: TestContext, identity: AccessIdentity, overrides: Partial<MobileBridge> = {}) {
  fakeWindow();
  const server = { identity, status: 200, urls: [] as string[] };
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    server.urls.push(url);
    return Response.json(server.identity, { status: server.status });
  });
  const { bridge, emit } = fakeMobileBridge('phone', overrides);
  const seen: MobileConnection[] = [];
  let ready = 0;
  const session = startMobileConnection(bridge, 'build', {
    onConnection: value => { seen.push(value); },
    onPush() {},
    onReady: () => { ready++; },
    onJump() {},
  });
  t.after(session.stop);
  return { server, emit, check: session.check, last: () => seen.at(-1), ready: () => ready };
}

test('没有原生桥时不渲染业务界面，设备身份也只看到说明', () => {
  const html = renderToStaticMarkup(createElement(AccessEntry, { children: '业务界面' }));
  assert.doesNotMatch(html, /业务界面|token|<input/);

  for (const identity of [device, remote]) {
    const notice = renderToStaticMarkup(createElement(BrowserNotice, { identity, error: '', onCheck() {} }));
    assert.match(notice, /请使用已配对的安卓 APP/);
  }
});

test('手机未就绪时不挂载子树', () => {
  const html = renderToStaticMarkup(createElement(MobileAccess, {
    bridge: fakeMobileBridge('phone').bridge,
    children: () => assert.fail('不应挂载'),
  }));
  assert.match(html, /正在连接电脑/);
});

test('未认证时只读取身份，不进入就绪', async t => {
  const phone = connect(t, remote);
  await settle();
  phone.check();
  await settle();
  assert.deepEqual([...new Set(phone.server.urls)], ['/api/access']);
  assert.equal(phone.ready(), 0);
  assert.equal(mobileStorage(), null);
  assert.deepEqual(phone.last(), { kind: 'offline', reason: 'network' });
});

test('断线禁止写入，重连补读成功后才恢复；补读失败继续等待', async t => {
  let reconnects = 0;
  const phone = connect(t, device, { reconnect: async () => { reconnects++; phone.server.identity = device; } });
  await settle();
  assert.equal(phone.ready(), 1);
  assert.equal(mobileWritable(), false);

  const modes: string[] = [];
  let fail = false;
  onMobileRecovery(async mode => { modes.push(mode); if (fail) throw new Error('未读取'); });
  phone.check();
  await settle();
  assert.equal(mobileWritable(), true);
  assert.deepEqual(phone.last(), { kind: 'online' });

  // 身份失效由原生换票一次，补读失败时不能开放写入。
  fail = true;
  phone.server.identity = remote;
  phone.check();
  await settle();
  await settle();
  assert.equal(reconnects, 1);
  assert.equal(mobileWritable(), false);
  assert.deepEqual(phone.last(), { kind: 'offline', reason: 'unverified' });

  fail = false;
  phone.check();
  await settle();
  assert.equal(mobileWritable(), true);
  assert.deepEqual(modes, ['initial', 'reconnect', 'reconnect']);
});

test('换票后身份仍无效时，不连续换票', async t => {
  let reconnects = 0;
  const phone = connect(t, device, { reconnect: async () => { reconnects++; } });
  await settle();
  phone.server.identity = remote;
  phone.check();
  await settle();
  phone.check();
  await settle();
  assert.equal(reconnects, 1);
  assert.equal(mobileWritable(), false);
});

test('配对失效后不再自动核对，原生重新连上才继续', async t => {
  const phone = connect(t, device);
  await settle();
  phone.check();
  await settle();
  phone.emit({ kind: 'disconnected', reason: 'invalid' });
  const reads = phone.server.urls.length;
  phone.check();
  await settle();
  assert.equal(phone.server.urls.length, reads);
  assert.deepEqual(phone.last(), { kind: 'offline', reason: 'invalid' });

  phone.emit({ kind: 'connected' });
  await settle();
  assert.deepEqual(phone.last(), { kind: 'online' });
});

test('业务 403 不触发重新登录，401 才核对身份', () => {
  const window = fakeWindow();
  let checks = 0;
  window.addEventListener('multivac.access-check', () => { checks++; });
  notifyAccessFailure(new Response(null, { status: 403 }));
  assert.equal(checks, 0);
  notifyAccessFailure(new Response(null, { status: 401 }));
  assert.equal(checks, 1);
});

test('身份响应只接受约定的三种形态', async t => {
  let body: unknown = device;
  t.mock.method(globalThis, 'fetch', async () => Response.json(body));
  assert.deepEqual(await readAccessIdentity(), device);
  body = { kind: 'remote', authenticated: true, loginEnabled: true };
  await assert.rejects(readAccessIdentity(), /访问身份响应无效/);
});

test('底栏只有 Inbox 显示数字，运行环属于各自栏目', () => {
  const html = renderToStaticMarkup(createElement(DeviceTabbar, {
    current: 'multivac', tabs: ['multivac', 'sessions', 'tasks', 'daily', 'inbox'],
    activity: { multivac: false, sessions: true, tasks: false, inbox: 120 }, onSelect() {},
  }));
  assert.equal(html.match(/device-tab-running/g)?.length, 1);
  assert.match(html, /aria-label="会话，有运行中的内容"/);
  assert.match(html, /aria-label="Inbox，120 项待处理"/);
  assert.match(html, />99\+</);
});

test('连接提示按状态给出文案，需要重新配对时不提供重试', () => {
  const render = (connection: MobileConnection) => renderToStaticMarkup(createElement(ConnectionStrip, { connection, onRetry() {} }));
  assert.equal(render({ kind: 'online' }), '');
  assert.match(render({ kind: 'checking' }), /正在核对最新状态/);
  assert.match(render({ kind: 'offline', reason: 'network' }), /正在自动重试.*重试<\/button>/);
  assert.doesNotMatch(render({ kind: 'offline', reason: 'invalid' }), /<button/);
});

test('设置页反映真实的底栏选择与通知状态', () => {
  const html = renderToStaticMarkup(createElement(DeviceSettings, {
    active: true, nav: { open() {}, back() {}, writable: true },
    connection: { kind: 'online' }, push: 'denied', webBuild: 'build-A',
    optionalTabs: { sessions: true, tasks: false }, onOptionalTabs() {}, unpair: async () => {}, notificationSettings: async () => {},
  }));
  assert.match(html, /role="switch" aria-checked="true" aria-label="会话放到底栏"/);
  assert.match(html, /role="switch" aria-checked="false" aria-label="任务放到底栏"/);
  assert.match(html, /系统通知已关闭/);
  assert.match(html, /去系统设置开启/);
  assert.match(html, /build-A/);
});
