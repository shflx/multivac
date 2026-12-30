import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { executable, hasProcessHost, systemEnvironment, windowsHelper } from './commands.js';

const execute = promisify(execFile);

export function listenerTool(): string | null {
  return ['/usr/sbin/lsof', '/usr/bin/lsof', '/usr/local/bin/lsof'].find(executable) ?? null;
}

/** 仅展示由系统确认为本次进程监听的回环端口。Windows 由持有 Job 的助手核对。 */
export async function listenerPorts(kind: 'group' | 'pid', pid: number): Promise<number[]> {
  const tool = listenerTool();
  if (!tool || !Number.isSafeInteger(pid) || pid < 1) return [];
  const { stdout } = await execute(tool, ['-nP', '-a', kind === 'group' ? '-g' : '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn'],
    { timeout: 1000, env: systemEnvironment() });
  return stdout.split('\n').filter(line => /^n(?:127\.0\.0\.1|\[::1\]):\d+$/u.test(line)).map(line => Number(line.split(':').at(-1)));
}

export function windowsSupervisor(mode: 'bash' | 'stdio' | 'restricted') {
  if (process.platform !== 'win32' || !hasProcessHost()) throw new Error('Windows 进程监护器不可用。');
  const child = spawn(windowsHelper, [mode], { stdio: ['pipe', 'pipe', 'pipe'], env: systemEnvironment(), windowsHide: true });
  child.stdin.on('error', () => {});
  return child;
}

/** 首行只在私有管道中传输，避免凭据或命令出现在进程列表。之后原样转发字节。 */
export function windowsStdio(program: string, args: string[], directory: string, env: NodeJS.ProcessEnv) {
  const child = windowsSupervisor('stdio');
  child.stdin.write(JSON.stringify({ program, args, directory, env, graceMillis: 1000 }) + '\n');
  return child;
}

export function stopStdio(child: ChildProcess) {
  if (process.platform === 'win32') child.stdin?.end();
  else child.kill('SIGTERM');
}
