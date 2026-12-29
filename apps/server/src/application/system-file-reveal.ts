import { spawn } from 'node:child_process';
import { dirname } from 'node:path';
import { executable, systemEnvironment, windowsHelper } from '../host/commands.js';

export type RevealCommand = (executable: string, args: readonly string[]) => Promise<void>;
export interface FileSystemActions { platform?: NodeJS.Platform; run?: RevealCommand }
const xdgOpen = '/usr/bin/xdg-open';
const macOpen = '/usr/bin/open';

export function fileManagerAvailable(platform = process.platform, environment = process.env): boolean {
  if (platform === 'win32') return executable(windowsHelper);
  if (platform === 'darwin') return executable(macOpen);
  return platform === 'linux' && executable(xdgOpen) && !!(environment.DISPLAY || environment.WAYLAND_DISPLAY);
}

export function desktopEnvironment(source = process.env) {
  const env = systemEnvironment();
  if (process.platform === 'linux') {
    for (const key of ['HOME', 'LANG', 'LC_ALL', 'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR',
      'XDG_CURRENT_DESKTOP', 'XDG_CONFIG_HOME', 'XDG_CONFIG_DIRS', 'XDG_DATA_HOME', 'XDG_DATA_DIRS', 'DBUS_SESSION_BUS_ADDRESS']) {
      if (source[key]) env[key] = source[key];
    }
  }
  return env;
}

export const runRevealCommand: RevealCommand = (program, args) => new Promise((resolve, reject) => {
  // xdg-open 可能要通过 D-Bus 冷启动文件管理器，首次打开目录会超过五秒。
  const timeout = program === xdgOpen ? 15_000 : 5_000;
  // 编辑器可能继承启动器的输出管道，导致启动器成功退出后仍要等到超时或关窗。
  const child = spawn(program, args, {
    shell: false, windowsHide: true, stdio: 'ignore', timeout, killSignal: 'SIGKILL', env: desktopEnvironment(),
  });
  child.once('error', reject);
  child.once('close', (code, signal) => {
    if (code === 0) resolve();
    else reject(Object.assign(new Error('系统文件操作失败。'), { code, signal, killed: child.killed }));
  });
});

/** 仅接收调用方重新核对过的本机绝对路径；Linux 的 xdg-open 不提供选中文件接口。 */
export async function systemFileAction(system: FileSystemActions, absolute: string, action: 'open' | 'file' | 'directory') {
  const platform = system.platform ?? process.platform;
  const run = system.run ?? runRevealCommand;
  if (!system.run && !fileManagerAvailable(platform)) throw new Error('本机没有可用的图形桌面或文件管理器。');
  if (platform === 'win32') return run(windowsHelper, [action === 'open' ? 'open-file' : `reveal-${action}`, absolute]);
  if (platform === 'linux') return run(xdgOpen, [action === 'file' ? dirname(absolute) : absolute]);
  if (platform !== 'darwin') throw new Error('当前平台不支持系统文件操作。');
  // 目录显式交给 Finder，避免把 .app 目录当作应用启动。
  return run(macOpen, action === 'open' ? [absolute] : action === 'file' ? ['-R', absolute]
    : ['-a', '/System/Library/CoreServices/Finder.app', absolute]);
}

/** 用系统默认程序打开时会直接运行、跳转或安装的类型，只允许用户自行在文件管理器中处理。 */
export const LAUNCHING_EXTENSIONS = new Set([
  'app', 'command', 'tool', 'terminal', 'workflow', 'action', 'scpt', 'scptd', 'applescript', 'pkg', 'mpkg', 'jar',
  'webloc', 'inetloc', 'fileloc', 'desktop', 'appimage', 'run', 'bin', 'deb', 'rpm', 'sh', 'bash', 'zsh',
  'exe', 'com', 'bat', 'cmd', 'ps1', 'psm1', 'psd1', 'msi', 'msp', 'msix', 'msixbundle', 'appx', 'appxbundle',
  'scr', 'cpl', 'msc', 'dll', 'reg', 'lnk', 'url', 'pif', 'hta', 'vbs', 'vbe', 'js', 'jse', 'wsh', 'wsf', 'chm', 'scf',
]);

export function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot >= 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : '';
}
