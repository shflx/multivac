import { app, BrowserWindow, dialog, shell } from 'electron';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchService, serviceEnvironment } from './service.mjs';

app.setName('Multivac');
const mac = process.platform === 'darwin';
if (process.platform === 'win32') app.setAppUserModelId('com.multivac.desktop');
let window;
let service;
let origin;
let phase = 'idle';

function stopping() {
  return phase === 'stopping' || phase === 'waiting' || phase === 'quitting';
}

function openWindow() {
  if (phase === 'waiting') return showStopStatus();
  if (!service?.running || !origin || phase !== 'idle') return;
  if (window) { window.show(); window.focus(); return; }
  const trustedOrigin = origin;
  const view = new BrowserWindow({ width: 1360, height: 900, minWidth: 480, minHeight: 420,
    show: false, autoHideMenuBar: !mac, title: 'Multivac', webPreferences: {
      preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
      nodeIntegration: false, contextIsolation: true, sandbox: true, webviewTag: false } });
  window = view;
  view.webContents.on('input-event', (_, event) => {
    if (event.type === 'gestureScrollBegin') view.webContents.send('history-scroll-phase', 'begin');
    if (event.type === 'gestureScrollEnd') view.webContents.send('history-scroll-phase', 'end');
  });
  // Windows 和 Linux 没有驻留托盘。关窗前询问，取消时保留窗口、终端和连接。
  if (!mac) view.on('close', event => {
    if (phase === 'closing' || !service.running) return;
    event.preventDefault();
    if (phase === 'idle') void confirmQuit();
  });
  view.once('closed', () => {
    if (window !== view) return;
    window = undefined;
    if (phase === 'closing' && service.running) void stopAndQuit();
  });
  const showWindow = () => {
    if (window === view && !view.isDestroyed() && service.running && !stopping()) view.show();
  };
  // Wayland 下隐藏窗口可能要等到显示后才有首帧，等待 ready-to-show 会让首次启动一直没有窗口。
  if (process.platform === 'linux' && app.commandLine.getSwitchValue('ozone-platform') === 'wayland') {
    view.webContents.once('did-finish-load', showWindow);
  } else {
    view.once('ready-to-show', showWindow);
  }
  view.webContents.on('will-prevent-unload', event => {
    if (dialog.showMessageBoxSync(view, { type: 'warning', title: '关闭 Multivac 窗口',
      message: '此页面还有未保存的内容。仍要关闭窗口吗？', buttons: ['取消', '关闭窗口'], defaultId: 0, cancelId: 0 }) === 1) {
      event.preventDefault(); // 用户确认后，允许窗口关闭。
    } else if (phase === 'closing') {
      phase = 'idle';
    }
  });
  // 本机页面保留 Web 能力；外站只能由系统浏览器打开，不进入桌面窗口。
  for (const event of ['will-navigate', 'will-redirect']) {
    view.webContents.on(event, details => {
      if (details.isMainFrame && URL.parse(details.url)?.origin !== trustedOrigin) details.preventDefault();
    });
  }
  view.webContents.setWindowOpenHandler(({ url }) => {
    const target = URL.parse(url);
    if (target && ['https:', 'http:'].includes(target.protocol) && !target.username && !target.password) {
      void shell.openExternal(target.href).catch(() => {});
    }
    return { action: 'deny' };
  });
  void view.loadURL(trustedOrigin).catch(() => {
    if (view.isDestroyed() || stopping() || !service.running) return;
    view.destroy();
    dialog.showErrorBox('无法打开 Multivac 窗口', mac
      ? '无法加载本次启动的本机服务。可从 Dock 再次打开窗口。' : '无法加载本机服务。请重新打开 Multivac。');
    if (!mac && !stopping()) void stopAndQuit();
  });
}

function quitNow() {
  phase = 'quitting';
  app.quit();
}

let statusDialog;
function showStopStatus() {
  statusDialog ??= dialog.showMessageBox({ type: 'warning', title: '尚未确认服务停止',
    message: '服务仍在收尾。Multivac 将等待服务退出，不会强制停止服务。',
    detail: mac ? '可从 Dock 查看停止状态。' : '再次启动 Multivac 可查看停止状态。服务退出后应用将自动退出。',
  }).finally(() => { statusDialog = undefined; });
}

async function stopAndQuit() {
  phase = 'stopping';
  let result = await service.stop();
  if (result === null) {
    phase = 'waiting';
    showStopStatus();
    // 启动失败时也必须监听迟到的退出；此时尚未注册运行期的中断处理。
    result = await service.exited;
    phase = 'stopping';
  }
  if (result.code !== 0) {
    await dialog.showMessageBox({ type: 'warning', title: '无法确认清理完成',
      message: '服务进程已退出，但未能确认任务、终端和连接均已正常收尾。' });
  }
  quitNow();
}

async function confirmQuit() {
  phase = 'confirming';
  const { response } = await dialog.showMessageBox({ type: 'warning', title: '退出 Multivac',
    message: '退出将停止 Multivac 服务，并断开工作区终端和手机连接。',
    detail: mac ? '退出前请保存页面上的修改。如需保留服务，请关闭窗口，不要退出 App。'
      : '退出前请保存页面上的修改。如需保留服务，请取消并最小化窗口。', buttons: ['取消', '退出并停止服务'], defaultId: 0, cancelId: 0 });
  if (phase !== 'confirming') return;
  if (response === 0) { phase = 'idle'; openWindow(); return; }
  if (!window) return stopAndQuit();
  // close 仍允许页面拒绝卸载，只有 closed 才能开始停止服务。
  phase = 'closing';
  window.close();
}

async function start(initializeEmptyDirectory = false) {
  const home = app.getPath('home');
  const node = app.isPackaged ? join(process.resourcesPath, 'runtime', 'bin', process.platform === 'win32' ? 'node.exe' : 'node') : process.env.MULTIVAC_DESKTOP_NODE;
  if (!node || !isAbsolute(node)) {
    dialog.showErrorBox('无法启动 Multivac', '从源码启动需要用 MULTIVAC_DESKTOP_NODE 指定标准 Node.js 的绝对路径。');
    quitNow();
    return;
  }
  const entry = app.isPackaged ? join(process.resourcesPath, 'service/apps/server/dist/main.js')
    : fileURLToPath(new URL('../server/dist/main.js', import.meta.url));
  service = launchService({ node, entry, home, initializeEmptyDirectory, environment: serviceEnvironment(process.env, home, node,
    process.argv.includes('--enable-remote-access')) });
  try {
    ({ origin } = await service.ready);
  } catch (error) {
    if (stopping()) return;
    if (process.platform === 'win32' && !initializeEmptyDirectory && error.code === 'DATA_DIR_EMPTY_INHERITED') {
      const stopped = await service.stop();
      if (stopping()) return;
      if (stopped) {
        const choice = dialog.showMessageBoxSync({
          type: 'warning', title: '保护 Multivac 数据', message: error.message,
          detail: `${join(home, '.multivac')}\n\n是否停止继承并移除其他帐户的读取权限？保留本人、系统和管理员原有的权限。仅当目录仍为空且属于当前用户时才会执行。`,
          buttons: ['退出', '收紧权限并重试'], defaultId: 0, cancelId: 0,
        });
        if (choice === 1) return start(true);
        quitNow();
        return;
      }
    }
    dialog.showErrorBox('无法启动 Multivac', error.message);
    if (service.running) await stopAndQuit();
    else quitNow();
    return;
  }
  void service.exited.then(() => {
    if (stopping()) return;
    origin = undefined;
    window?.destroy();
    dialog.showErrorBox('Multivac 服务已中断', '无法确认服务已正常收尾。请重新打开 Multivac。');
    quitNow();
  });
  if (phase === 'idle') openWindow();
}

if (!app.requestSingleInstanceLock()) quitNow();
else {
  app.on('window-all-closed', () => {}); // macOS 从 Dock 恢复；服务收尾期间保留单实例锁。
  app.on('activate', openWindow);
  app.on('second-instance', openWindow);
  app.on('before-quit', event => {
    if (phase === 'quitting' || (!service?.running && !stopping())) return;
    event.preventDefault();
    if (phase === 'waiting') showStopStatus();
    if (phase === 'idle') void confirmQuit();
  });
  void app.whenReady().then(() => start());
}
