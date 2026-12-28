import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, parse, resolve } from 'node:path';
import { runtimePathsOverlap } from '../runtime-config.js';
import { executable, hasProcessHost } from './commands.js';
import { linuxExit, linuxIsolationInstalled, linuxRestricted, stopLinuxRestricted } from './linux-isolation.js';
import { windowsSupervisor } from './processes.js';

export interface RestrictedCommand {
  program: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  macProfile: string;
  read: string[];
  write: string[];
  protectedPaths: readonly string[];
  input?: Buffer | undefined;
  repository?: { gitDirectory: string; commonDirectory: string; branch?: string } | undefined;
}

export function isolationInstalled(): boolean {
  if (process.platform === 'linux') return linuxIsolationInstalled();
  if (process.platform === 'win32') return hasProcessHost();
  return process.platform === 'darwin' && executable('/usr/bin/sandbox-exec');
}

/** 受控 Git、Skill 与旧受限执行都不能回退到普通 shell。 */
export function spawnRestricted(command: RestrictedCommand) {
  if (!isolationInstalled()) throw new Error('本机缺少受限执行组件，已拒绝执行。');
  if (process.platform !== 'darwin') {
    for (const path of [...command.read, ...command.write]) {
      if (!isAbsolute(path) || resolve(path) === parse(path).root || !existsSync(path)
        || realpathSync(path) !== resolve(path) || command.protectedPaths.some(root => runtimePathsOverlap(path, root))) {
        throw new Error('受限执行目录不安全或与内部保护目录重叠。');
      }
    }
  }
  const child = process.platform === 'linux' ? linuxRestricted(command)
    : process.platform === 'win32' ? windowsSupervisor('restricted')
      : spawn('/usr/bin/sandbox-exec', ['-p', command.macProfile, command.program, ...command.args],
        { cwd: command.cwd, env: command.env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => {});
  if (process.platform === 'win32') {
    const { program, args, cwd: directory, env, read, write, input, repository } = command;
    child.stdin.write(JSON.stringify({ program, args, directory, env, read, write, inputLength: input?.length ?? 0, ...repository }) + '\n');
    if (input) child.stdin.write(input);
    // 请求体结束后保留管道，EOF 同时覆盖显式取消和宿主断开。
  } else child.stdin.end(command.input);
  return child;
}

export function stopRestricted(child: ChildProcess) {
  if (process.platform === 'linux') stopLinuxRestricted(child);
  else if (process.platform === 'win32') child.stdin?.end();
  else child.kill('SIGKILL');
}

export function restrictedExit(child: ChildProcess, code: number | null): number | null | undefined {
  if (process.platform === 'linux') return linuxExit(child);
  if (process.platform !== 'win32') return code;
  // 助手确认 Job 为空并处理完输出后才返回带标记的退出码。
  return code !== null && code >>> 16 === 0x5a54 ? code & 0xffff : undefined;
}
