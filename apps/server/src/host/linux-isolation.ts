import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import type { Readable, Writable } from 'node:stream';
import { executable, systemEnvironment } from './commands.js';
import type { RestrictedCommand } from './restricted.js';

const bubblewrap = '/usr/bin/bwrap';

export function linuxIsolationInstalled() {
  return process.arch === 'x64' && executable(bubblewrap);
}

/** x86-64 的经典 BPF。拒绝其他 ABI、派生进程、套接字和变更隔离边界的调用。
 * 允许 V8 创建同进程线程。clone3 返回 ENOSYS，使 libc 用参数可以核对的 clone。
 */
export function linuxFilter(): Buffer {
  const instructions: Buffer[] = [];
  const op = (code: number, value: number, yes = 0, no = 0) => {
    const b = Buffer.alloc(8);
    b.writeUInt16LE(code); b[2] = yes; b[3] = no; b.writeUInt32LE(value, 4);
    instructions.push(b);
  };
  const load = 0x20, equal = 0x15, ge = 0x35, test = 0x45, ret = 0x06;
  const deny = 0x50001, allow = 0x7fff0000;
  op(load, 4); op(equal, 0xc000003e, 1); op(ret, deny);
  op(load, 0); op(ge, 0x40000000, 0, 1); op(ret, deny);
  op(equal, 435, 0, 1); op(ret, 0x50026);
  op(equal, 56, 0, 3); op(load, 16); op(test, 0x10000, 1); op(ret, deny);
  op(load, 0);
  for (const nr of [41, 53, 57, 58, 101, 155, 165, 166, 272, 303, 304, 308, 310, 311, 321,
    425, 426, 427, 428, 429, 430, 431, 432, 433, 438, 442]) {
    op(equal, nr, 0, 1); op(ret, deny);
  }
  op(ret, allow);
  return Buffer.concat(instructions);
}

const runtime = ['/usr/lib', '/usr/lib64', '/lib', '/lib64', '/etc/ld.so.cache', '/usr/share/git-core', '/usr/share/locale'];
const exits = new WeakMap<ChildProcess, number | null>();
const cancellations = new WeakMap<ChildProcess, () => void>();

export function linuxRestricted(command: RestrictedCommand) {
  if (!linuxIsolationInstalled()) throw new Error('受限执行需要 x64 Linux 与 /usr/bin/bwrap。');
  const args = ['--json-status-fd', '4', '--as-pid-1', '--unshare-user', '--unshare-net',
    '--unshare-pid', '--unshare-ipc', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--proc', '/proc', '--dev', '/dev'];
  for (const path of runtime) if (existsSync(path)) args.push('--ro-bind', path, path);
  const mounts = new Map<string, string>();
  for (const path of command.read) mounts.set(path, '--ro-bind');
  for (const path of command.write) mounts.set(path, '--bind');
  for (const [path, flag] of [...mounts].sort(([a], [b]) => a.length - b.length)) args.push(flag, path, path);
  // 旧版受限 bash 允许用 exec 原位切换到随服务提供的 Node，仍不能派生子进程。
  if (command.program === '/bin/bash') args.push('--ro-bind', realpathSync(process.execPath), process.execPath);
  args.push('--ro-bind', realpathSync(command.program), command.program, '--remount-ro', '/', '--chdir', command.cwd,
    '--clearenv');
  for (const [key, value] of Object.entries(command.env)) if (value !== undefined) args.push('--setenv', key, value);
  args.push('--seccomp', '3', '--', command.program, ...command.args);
  const child = spawn(bubblewrap, args, { stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'], env: systemEnvironment() });
  const filter = child.stdio[3] as Writable;
  filter.on('error', () => {});
  filter.end(linuxFilter());

  // bwrap 本身负责回收命名空间内的 PID 1。取消时只终止经父子关系复核的成员，
  // 即使取消早于首条状态，也必须保留外层监护器直到它实际回收子进程。
  let status = '', pid = 0, cancelled = false, closed = false;
  const cancel = () => {
    cancelled = true;
    if (!pid || !child.pid || closed) return;
    try {
      const parent = readFileSync(`/proc/${pid}/status`, 'utf8').match(/^PPid:\s+(\d+)$/mu);
      if (Number(parent?.[1]) === child.pid) process.kill(pid, 'SIGKILL');
    } catch { /* 已退出时仍等 close；无身份时不发送信号。 */ }
  };
  cancellations.set(child, cancel);
  (child.stdio[4] as Readable).on('data', (chunk: Buffer) => {
    status += chunk.toString('utf8');
    pid = Number(status.match(/"child-pid"\s*:\s*(\d+)[,\s}]/u)?.[1] ?? 0);
    if (cancelled) cancel();
  });
  child.once('close', code => {
    closed = true;
    // 外层挂载失败也可能返回 1，不能把它当成 git config 的“未配置”。
    exits.set(child, !cancelled && pid > 0 ? code : null);
  });
  return child;
}

export function linuxExit(child: ChildProcess) { return exits.get(child) ?? null; }

export function stopLinuxRestricted(child: ChildProcess) { cancellations.get(child)?.(); }
