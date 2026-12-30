import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const entry = new URL('./main.mjs', import.meta.url);
const source = readFileSync(entry, 'utf8').replace(/^import .*$/gm, '')
  .replaceAll('import.meta.url', JSON.stringify(entry.href));

function prevented(sender, name) {
  let cancelled = false;
  sender.emit(name, { preventDefault() { cancelled = true; } });
  return cancelled;
}

async function desktop(platform, { failure, dirty = false, lock = true, timeout = false, deferClose = false } = {}) {
  const trace = [];
  let view;
  const dialog = {
    response: 1, discard: 0,
    async showMessageBox({ title }) { trace.push(title); return { response: this.response }; },
    showMessageBoxSync(_, { title }) { trace.push(title); return this.discard; },
    showErrorBox(title) { trace.push(title); },
  };
  const app = Object.assign(new EventEmitter(), {
    setName() {}, setAppUserModelId() {}, requestSingleInstanceLock: () => lock,
    getPath: () => '/home', whenReady: async () => {}, commandLine: { getSwitchValue: () => '' },
    quit() { if (!prevented(app, 'before-quit')) trace.push('quit'); },
  });
  class BrowserWindow extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {} });
    constructor() { super(); view = this; trace.push('window'); }
    async loadURL() { if (failure === 'load') throw Error('load'); }
    isDestroyed() { return this !== view; }
    close() {
      if (prevented(this, 'close')) return;
      // Electron 中阻止 will-prevent-unload 的默认动作才表示允许卸载。
      if (dirty && !prevented(this.webContents, 'will-prevent-unload')) return;
      if (!deferClose) this.destroy();
    }
    destroy() { trace.push('closed'); view = undefined; this.emit('closed'); }
    show() {}
    focus() {}
  }
  let exit;
  function launchService() {
    trace.push('launch');
    const service = {
      running: true,
      ready: failure === 'startup' ? Promise.reject(Error('startup')) : Promise.resolve({ origin: 'http://localhost' }),
      exited: new Promise(resolve => {
        exit = (code = 0) => { service.running = false; resolve({ code }); };
      }),
      async stop() {
        trace.push('stop');
        if (timeout) return null;
        exit();
        return service.exited;
      },
    };
    return service;
  }
  runInNewContext(source, { app, BrowserWindow, dialog, launchService, serviceEnvironment() {},
    process: { platform, env: { MULTIVAC_DESKTOP_NODE: '/node' }, argv: [] },
    isAbsolute: () => true, fileURLToPath: () => '', URL });
  await tick();
  return { app, dialog, trace, exit, get window() { return view; } };
}

for (const platform of ['linux', 'win32']) {
  test(`${platform}: 返回编辑保留原窗口，明确放弃后才停服务`, async () => {
    const run = await desktop(platform, { dirty: true });
    const view = run.window;
    view.close();
    run.app.quit();
    await tick();
    assert.equal(run.window, view);
    assert.deepEqual(run.trace, ['launch', 'window', '退出 Multivac', '关闭 Multivac 窗口']);
    run.dialog.discard = 1;
    run.app.quit();
    await tick();
    assert.deepEqual(run.trace.slice(4), ['退出 Multivac', '关闭 Multivac 窗口', 'closed', 'stop', 'quit']);
  });

  test(`${platform}: 干净页面每次只确认一次，取消后可再关窗`, async () => {
    const run = await desktop(platform);
    run.dialog.response = 0;
    run.window.close();
    await tick();
    run.dialog.response = 1;
    run.window.close();
    await tick();
    assert.deepEqual(run.trace, ['launch', 'window', '退出 Multivac', '退出 Multivac', 'closed', 'stop', 'quit']);
  });

  for (const failure of ['startup', 'load']) {
    test(`${platform}: ${failure} 失败且停止超时，重复启动可查看状态，迟到退出完成收尾`, async () => {
      const run = await desktop(platform, { failure, timeout: true });
      assert.equal(run.window, undefined);
      assert.deepEqual(run.trace.slice(-2), ['stop', '尚未确认服务停止']);
      const before = run.trace.length;
      run.app.emit('second-instance');
      await tick();
      assert.deepEqual(run.trace.slice(before), ['尚未确认服务停止']);
      assert.ok(!run.trace.includes('quit'));
      run.exit(failure === 'load' ? 1 : 0);
      await tick();
      assert.deepEqual(run.trace.slice(before + 1), failure === 'load' ? ['无法确认清理完成', 'quit'] : ['quit']);
    });
  }
}

test('退出确认后仍需等待 closed，期间重复退出或激活不重复收尾', async () => {
  const run = await desktop('linux', { deferClose: true, timeout: true });
  run.app.quit();
  await tick();
  run.app.quit();
  run.app.emit('activate');
  assert.deepEqual(run.trace, ['launch', 'window', '退出 Multivac']);
  run.window.destroy();
  await tick();
  assert.deepEqual(run.trace.slice(3), ['closed', 'stop', '尚未确认服务停止']);
  run.exit();
  await tick();
  assert.deepEqual(run.trace.slice(6), ['quit']);
});

test('macOS 关窗驻留、激活重开、退出才停止服务', async () => {
  const run = await desktop('darwin');
  run.window.close();
  run.app.emit('activate');
  assert.deepEqual(run.trace, ['launch', 'window', 'closed', 'window']);
  run.app.quit();
  await tick();
  assert.deepEqual(run.trace.slice(4), ['退出 Multivac', 'closed', 'stop', 'quit']);
});

test('拿不到单实例锁不启动服务', async () => {
  const run = await desktop('win32', { lock: false });
  assert.deepEqual(run.trace, ['quit']);
});
