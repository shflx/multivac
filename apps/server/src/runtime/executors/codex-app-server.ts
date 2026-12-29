import { requireWorkspaceShell } from '../../host/commands.js';
import { stopStdio, windowsStdio } from '../../host/processes.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import WebSocket from 'ws';
import type { ReportAgentActivity } from '../../modules/terminals/claude-activity.js';
import { relayCodexTerminal } from './codex-terminal-activity.js';
import type { CodexThreads } from '../../modules/terminals/codex-threads.js';
import { shellQuote, terminalEnvironment } from './terminal-process.js';

const READY_TIMEOUT_MILLIS = 15_000;
const REQUEST_TIMEOUT_MILLIS = 15_000;

/** 选取一个本机空闲端口；只监听回环地址。 */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => (address && typeof address === 'object' ? resolve(address.port) : reject(new Error('无法分配端口。'))));
    });
  });
}

const sleep = (millis: number) => new Promise(resolve => setTimeout(resolve, millis));

interface Connection {
  endpoint: string;
  socket: WebSocket;
  pending: Map<number, (message: { result?: unknown; error?: { message?: string } }) => void>;
  next: number;
}

/**
 * Multivac 自管的 Codex app-server（WebSocket，仅回环地址）。
 *
 * - 按需启动一个实例，所有 Codex 终端共用；与终端使用同一登录 shell 环境找到同一个 codex。
 * - 控制连接创建并命名会话，随后退订并只读查询线程状态。审批等交互留给终端里的 Codex。
 * - 只停止自己启动的进程，不接管桌面应用或其他程序启动的 daemon。
 * app-server 协议标为实验性，消息不带 jsonrpc 字段；升级 Codex 后需复验。
 */
export class CodexAppServer implements CodexThreads {
  private connection: Promise<Connection> | null = null;
  private daemon: { child: ChildProcess; endpoint: string } | null = null;
  private closed = false;

  async endpoint(): Promise<string> {
    return (await this.connect()).endpoint;
  }

  async createThread(cwd: string, name: string): Promise<string> {
    const connection = await this.connect();
    const started = await this.request(connection, 'thread/start', { cwd, ephemeral: false }) as { thread?: { id?: unknown } };
    const threadId = started.thread?.id;
    if (typeof threadId !== 'string' || !threadId) throw new Error('Codex app-server 未返回会话 ID。');
    await this.request(connection, 'thread/name/set', { threadId, name });
    await this.request(connection, 'thread/unsubscribe', { threadId }).catch(() => {});
    return threadId;
  }

  observeTerminal(endpoint: string, threadId: string, report: ReportAgentActivity) {
    const daemon = this.daemon;
    return relayCodexTerminal(endpoint, threadId, async () => {
      // 重连只能读取同一次启动的 app-server，不能把旧实例迁到新服务。
      if (daemon?.endpoint !== endpoint || this.daemon !== daemon) throw new Error('Codex app-server 实例已变更。');
      if (!this.connection) report(null, 'unknown');
      const connection = await this.connect();
      if (connection.endpoint !== endpoint || this.daemon !== daemon) throw new Error('Codex app-server 实例已变更。');
      return this.request(connection, 'thread/read', { threadId, includeTurns: false }, 2000);
    }, report);
  }

  async close(): Promise<void> {
    this.closed = true;
    const connection = await this.connection?.catch(() => null);
    connection?.socket.close();
    this.connection = null;
    if (this.daemon) stopStdio(this.daemon.child);
  }

  private connect(): Promise<Connection> {
    if (this.closed) return Promise.reject(new Error('Codex app-server 已停止。'));
    if (!this.connection) {
      const attempt = this.openControl();
      this.connection = attempt;
      void attempt.catch(() => { if (this.connection === attempt) this.connection = null; });
    }
    return this.connection;
  }

  private async startDaemon() {
    const endpoint = `ws://127.0.0.1:${await freePort()}`;
    // 看门狗：Multivac 异常退出（未走正常关闭）时也在 1 秒内结束 app-server，避免遗留进程继续占用会话，
    // 导致下次接回时提示会话已在别处打开。结束看门狗（SIGTERM）时一并结束 app-server。
    // 外壳以 detached 方式启动，成为独立进程组的组长，app-server（npm 启动器与 codex 本体）都在这一组中；
    // 结束时按组发送信号。仍有终端连接时 app-server 可能不响应 SIGTERM，5 秒后改用 SIGKILL。
    const script = [
      `codex app-server --listen ${shellQuote(endpoint)} & server=$!`,
      'stop() { trap "" TERM INT HUP; kill -TERM 0 2>/dev/null; i=0; while kill -0 "$server" 2>/dev/null && [ $i -lt 5 ]; do sleep 1; i=$((i + 1)); done; kill -KILL 0 2>/dev/null; }',
      'trap \'stop; exit 0\' TERM INT HUP',
      `while kill -0 ${process.pid} 2>/dev/null && kill -0 "$server" 2>/dev/null; do sleep 1; done`,
      'stop',
    ].join('\n');
    const child = process.platform === 'win32'
      ? windowsStdio(requireWorkspaceShell(), ['-l', '-c', `exec codex app-server --listen ${shellQuote(endpoint)}`], homedir(), terminalEnvironment(process.env))
      : spawn(process.env.SHELL || '/bin/sh', ['-l', '-c', script], {
      detached: true,
      cwd: homedir(), env: terminalEnvironment(process.env), stdio: ['ignore', 'ignore', 'ignore'],
    });
    child.stdout?.resume(); child.stderr?.resume();
    const daemon = { child, endpoint };
    this.daemon = daemon;
    const reset = () => { if (this.daemon === daemon) this.daemon = null; };
    child.once('error', reset);
    child.once('exit', reset);
    return daemon;
  }

  private async openControl(): Promise<Connection> {
    const starting = !this.daemon;
    const daemon = this.daemon ?? await this.startDaemon();
    const { child, endpoint } = daemon;
    const deadline = Date.now() + (starting ? READY_TIMEOUT_MILLIS : 2000);
    let socket: WebSocket | null = null;
    while (!socket) {
      if (this.daemon !== daemon) throw new Error('Codex app-server 已退出。');
      if (Date.now() > deadline) {
        if (starting) stopStdio(child);
        throw new Error('Codex app-server 连接超时。');
      }
      socket = await new Promise<WebSocket | null>(resolve => {
        const candidate = new WebSocket(endpoint, { handshakeTimeout: 1000 });
        candidate.once('open', () => resolve(candidate));
        candidate.on('error', () => resolve(null));
      });
      if (!socket) await sleep(200);
    }
    const connection: Connection = { endpoint, socket, pending: new Map(), next: 1 };
    const attempt = this.connection;
    socket.on('message', raw => {
      let message: { id?: unknown; method?: unknown; result?: unknown; error?: { message?: string } };
      try { message = JSON.parse(String(raw)); } catch { return; }
      // 只处理本连接请求的响应；通知与服务端请求不在控制连接上处理（会话创建后即退订）。
      if (typeof message.id === 'number' && message.method === undefined) {
        connection.pending.get(message.id)?.(message);
        connection.pending.delete(message.id);
      }
    });
    // 控制连接断开时结束在途请求。仍存活的 app-server 和 TUI 保持原连接。
    const reset = () => {
      if (this.connection === attempt) this.connection = null;
      for (const resolve of connection.pending.values()) resolve({ error: { message: 'Codex app-server 连接已断开。' } });
      connection.pending.clear();
    };
    socket.once('close', reset);
    socket.on('error', () => socket.terminate());
    try {
      await this.request(connection, 'initialize', { clientInfo: { name: 'multivac', title: 'Multivac', version: '0.1.0' } });
      socket.send(JSON.stringify({ method: 'initialized', params: {} }));
    } catch (error) {
      socket.terminate();
      if (starting) stopStdio(child);
      throw error;
    }
    return connection;
  }

  private request(connection: Connection, method: string, params: unknown, timeout = REQUEST_TIMEOUT_MILLIS): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = connection.next++;
      const timer = setTimeout(() => { connection.pending.delete(id); reject(new Error(`Codex app-server 请求超时：${method}`)); }, timeout);
      connection.pending.set(id, message => {
        clearTimeout(timer);
        if (message.error) reject(new Error(`Codex app-server ${method} 失败：${message.error.message ?? '未知错误'}`));
        else resolve(message.result);
      });
      connection.socket.send(JSON.stringify({ id, method, params }), error => {
        if (!error) return;
        connection.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      });
    });
  }
}
