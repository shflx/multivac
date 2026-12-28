import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { requireWorkspaceShell, systemEnvironment, windowsHelper } from '../../host/commands.js';
import { checkLocalPath } from '../../host/paths.js';
import { posixTerminalShell, ptyBinding, type HostPty } from '../../host/pty.js';
import type { TerminalPreset, TerminalSize } from '@multivac/contracts';
import { CODEX_RELAY_KEY_ENV } from '../../modules/terminals/terminal-process.js';
const execute = promisify(execFile);
/** COLORFGBG 声明浅色背景（前景 0、背景 15），供不查询终端颜色的程序选择配色。 */
export function terminalEnvironment(source: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries({ ...source, TERM: 'xterm-256color', COLORTERM: 'truecolor', COLORFGBG: '0;15' })
    .filter((entry): entry is [string, string] => entry[1] !== undefined &&
      !/^(MULTIVAC_|PI_|CODEX_HOME$|NODE_OPTIONS$|NODE_PATH$|GOOGLE_APPLICATION_CREDENTIALS$|AWS_ACCESS_KEY_ID$|AWS_SECRET_ACCESS_KEY$|AWS_SESSION_TOKEN$)|(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|SECRET|PASSWORD)$/i.test(entry[0])));
}
export function shellQuote(text: string): string { return `'${text.replaceAll("'", "'\\''")}'`; }
export function terminalCommand(preset: TerminalPreset): string | null {
  if (preset.kind === 'blank') return null;
  const executable = preset.kind === 'custom' ? preset.executable : preset.kind === 'antigravity' ? 'agy' : preset.kind;
  return ['exec', ...[executable, ...preset.argv].map(shellQuote)].join(' ');
}
interface ProcessIdentity { pid: number; ppid: number; pgid: number; sessionReference: string; born: string; state: string }
async function processTable(): Promise<ProcessIdentity[]> {
  const { stdout } = await execute('/bin/ps', ['-axo', process.platform === 'linux' ? 'pid=,ppid=,pgid=,sid=,lstart=,stat=' : 'pid=,ppid=,pgid=,sess=,lstart=,stat='], { maxBuffer: 4 * 1024 * 1024, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } });
  return stdout.trim().split('\n').filter(Boolean).map(line => {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 10) throw new Error('无法核对终端进程身份。');
    return { pid: Number(fields[0]), ppid: Number(fields[1]), pgid: Number(fields[2]), sessionReference: fields[3]!, born: fields.slice(4, 9).join(' '), state: fields[9]! };
  });
}

/** 只操作本实例观察到且身份仍匹配的 PID；不宣称能捕获观察前就脱组的进程。 */
export class TerminalProcess {
  readonly pty: HostPty;
  private owned = new Map<number, ProcessIdentity>();
  private root: ProcessIdentity | undefined;
  private observation: Promise<void> | undefined;
  private timer?: ReturnType<typeof setInterval>;
  private readonly terminalId = randomUUID();
  private jobStopped = false;
  private rootExited = false;
  /** forkpty 为子进程建立新会话，初始会话首领 PID 即 SID。macOS ps sess 是内核引用，不能当成 SID。 */
  readonly sessionId: number;
  private stopping: Promise<boolean> | undefined;
  private exit: { exitCode: number; signal?: number } | undefined;
  onOutput: (data: Buffer) => void = () => {};
  onExit: (exit: { exitCode: number; signal?: number }) => void = () => {};
  private listeners: { dispose(): void }[];
  constructor(directory: string, preset: TerminalPreset, size: TerminalSize, codexRelayKey?: string) {
    const command = terminalCommand(preset);
    const windows = process.platform === 'win32';
    checkLocalPath(directory);
    const args = windows
      ? ['terminal', this.terminalId, String(process.pid), requireWorkspaceShell(), ...(command ? [Buffer.from(command).toString('base64')] : [])]
      : ['-l', '-i', ...(command ? ['-c', command] : [])];
    this.pty = ptyBinding().spawn(windows ? windowsHelper : posixTerminalShell(), args, {
      cwd: directory, ...size, name: 'xterm-256color', env: { ...terminalEnvironment(process.env), ...(codexRelayKey ? { [CODEX_RELAY_KEY_ENV]: codexRelayKey } : {}) },
      encoding: windows ? 'utf8' : null, ...(windows ? { useConpty: true } : {}),
    });
    this.sessionId = this.pty.pid;
    // 根进程退出后 PTY 写入会以 EIO 失败（例如退出前后到达的输入或终端查询应答），直接丢弃。
    const write = this.pty.write.bind(this.pty);
    const resize = this.pty.resize.bind(this.pty);
    this.pty.write = (data: string | Buffer) => { if (!this.rootExited) write(data); };
    this.pty.resize = (cols: number, rows: number) => { if (!this.rootExited) resize(cols, rows); };
    this.listeners = [this.pty.onData(data => this.onOutput(Buffer.isBuffer(data) ? data : Buffer.from(data))), this.pty.onExit(exit => {
      if (windows) {
        this.jobStopped = exit.exitCode >>> 16 === 0x5a53;
        exit = { exitCode: this.jobStopped ? exit.exitCode & 0xffff : 125 };
      }
      this.rootExited = true; this.exit = exit; this.onExit(exit);
    })];
    if (windows) return;
    this.timer = setInterval(() => { void this.observe().catch(() => {}); }, 200);
    this.timer.unref();
    void this.observe().catch(() => {});
  }
  observe(): Promise<void> {
    if (process.platform === 'win32') return Promise.resolve();
    if (this.observation) return this.observation;
    // 查询较慢时合并请求，避免停止操作排在过期的采样之后。
    this.observation = processTable().then(table => {
      const root = table.find(item => item.pid === this.pty.pid);
      if (!this.root && !this.rootExited && root) { this.root = root; this.owned.set(root.pid, root); }
      const current = new Map(table.map(item => [item.pid, item]));
      const belongs = (pid: number) => { const previous = this.owned.get(pid); return previous && current.get(pid)?.born === previous.born; };
      for (const [pid, previous] of this.owned) if (current.get(pid)?.born !== previous.born) this.owned.delete(pid);
      let changed = true;
      while (changed) {
        changed = false;
        for (const item of table) {
          if (belongs(item.pid)) continue;
          if (belongs(item.ppid) || this.root && belongs(this.root.pid) && item.pgid === this.root.pgid && item.sessionReference === this.root.sessionReference) {
            this.owned.set(item.pid, item); changed = true;
          }
        }
      }
    }).finally(() => { this.observation = undefined; });
    return this.observation;
  }
  private async survivors(): Promise<ProcessIdentity[]> {
    await this.observe();
    const table = await processTable();
    // 僵尸也不假报消失；交由系统回收后再确认。
    return table.filter(item => this.owned.get(item.pid)?.born === item.born);
  }
  stop(): Promise<boolean> {
    if (this.stopping) return this.stopping;
    this.pty.resume();
    this.stopping = (async () => {
      try {
        if (process.platform === 'win32') {
          // Job 的退出标志由助手报告。Event 尚未创建时短暂等待，绝不按旧 PID 终止。
          for (let attempt = 0; !this.rootExited && attempt < 40; attempt++) {
            if (attempt % 5 === 0) {
              await execute(windowsHelper, ['terminal-stop', this.terminalId],
                { env: systemEnvironment(), timeout: 2000, windowsHide: true }).catch(() => {});
            }
            await new Promise(resolve => setTimeout(resolve, 100));
          }
          return this.jobStopped;
        }
        for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
          for (const item of await this.survivors()) {
            try { process.kill(item.pid, signal); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
          }
          // 根还未出现在 ps 时不能据此报成功，也不能按未经核对的旧 PID 操作。
          for (let attempt = 0; attempt < 15; attempt++) {
            if (this.rootExited && (await this.survivors()).length === 0) return true;
            await new Promise(resolve => setTimeout(resolve, 100));
          }
        }
        return false;
      } catch { return false; }
      finally { this.stopping = undefined; }
    })();
    return this.stopping;
  }
  get result() { return this.exit; }
  dispose(): void { clearInterval(this.timer); for (const listener of this.listeners) listener.dispose(); this.listeners = []; }
}
