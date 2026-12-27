import { createRequire } from 'node:module';
import { executable, workspaceShell } from './commands.js';

// node-pty 是可选组件，缺少本机绑定时工作台仍能启动。此处只描述服务实际使用的 API。
interface Disposable { dispose(): void }
export interface HostPty {
  pid: number;
  onData(listener: (data: string | Buffer) => void): Disposable;
  onExit(listener: (exit: { exitCode: number; signal?: number }) => void): Disposable;
  write(data: string | Buffer): void;
  resize(cols: number, rows: number): void;
  pause(): void;
  resume(): void;
  kill(signal?: string): void;
}
interface Binding {
  spawn(file: string, args: string[], options: {
    cwd: string; cols: number; rows: number; name: string; env: Record<string, string>; encoding: null | 'utf8'; useConpty?: boolean;
  }): HostPty;
}
const load = createRequire(import.meta.url);
let binding: Binding | undefined;
export function ptyBinding(): Binding {
  try {
    if (!binding) {
      // Windows 版第一次 spawn 才载入 ConPTY，单独 require 包不能证明 ABI 可用。
      if (process.platform === 'win32') load('node-pty/lib/utils').loadNativeModule('conpty');
      binding = load('node-pty') as Binding;
    }
    return binding;
  } catch { throw new Error('终端组件 node-pty 未安装或与当前 Node 版本不兼容。'); }
}

export interface TerminalHost {
  platform: NodeJS.Platform;
  arch: string;
  bindingAvailable?: () => boolean;
  shellAvailable?: () => boolean;
}

const posixShellHint = '项目终端需要可执行的绝对路径 SHELL 和系统 ps 工具。';

/** 终端在项目目录启动。拒绝相对解释器路径，创建 PTY 前检查观察进程所需的 ps。 */
export function posixTerminalShell(shell = process.env.SHELL, exists = executable): string {
  const program = shell || '/bin/sh';
  if (!program.startsWith('/') || !exists(program) || !exists('/bin/ps')) throw new Error(posixShellHint);
  return program;
}

export function terminalUnavailable(host: TerminalHost = process): string | null {
  if (!(host.platform === 'darwin' && host.arch === 'arm64' || ['linux', 'win32'].includes(host.platform) && host.arch === 'x64')) {
    return '当前主机不支持项目终端。';
  }
  if (host.platform === 'win32') {
    if (!(host.shellAvailable?.() ?? (process.platform === 'win32' && !!workspaceShell()))) {
      return '项目终端需要 Git for Windows 和 Windows 进程监护器。';
    }
  } else {
    try { if (!(host.shellAvailable?.() ?? posixTerminalShell())) return posixShellHint; }
    catch { return posixShellHint; }
  }
  try {
    if (host.bindingAvailable ? host.bindingAvailable() : typeof ptyBinding().spawn === 'function') return null;
  } catch { /* 安装可选绑定后重启生效。 */ }
  return '终端组件不可用，请安装与服务端 Node 匹配的 node-pty。';
}
