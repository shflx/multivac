import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import WebSocket, { WebSocketServer, type RawData } from 'ws';
import type { TerminalAgentActivity } from '@multivac/contracts';
import type { CodexTerminalActivity } from '../../modules/terminals/codex-threads.js';
import type { ReportAgentActivity } from '../../modules/terminals/claude-activity.js';

export function codexThreadActivity(result: unknown, expected: string): TerminalAgentActivity {
  const thread = (result as { thread?: { id?: unknown; status?: { type?: unknown; activeFlags?: unknown } } } | null)?.thread;
  if (thread?.id !== expected) return 'unknown';
  const status = thread.status;
  if (status?.type === 'idle') return 'idle';
  if (status?.type !== 'active' || !Array.isArray(status.activeFlags)) return 'unknown';
  if (status.activeFlags.some(flag => flag === 'waitingOnApproval' || flag === 'waitingOnUserInput')) return 'waiting';
  return status.activeFlags.length === 0 ? 'processing' : 'unknown';
}

interface Message {
  id?: string | number;
  method?: string;
  params?: { threadId?: string };
  result?: { thread?: { id?: string } };
  error?: unknown;
}
const THREAD_SWITCHES = new Set(['thread/start', 'thread/resume', 'thread/fork']);
const MAX_BUFFER_BYTES = 32 * 1024 * 1024;

/** 按终端观察 TUI 的线程绑定。协议帧原样转发，不记录内容或应答审批。 */
export async function relayCodexTerminal(upstream: string, threadId: string, read: () => Promise<unknown>, report: ReportAgentActivity): Promise<CodexTerminalActivity> {
  const key = randomUUID();
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: MAX_BUFFER_BYTES,
    verifyClient: ({ req }: { req: IncomingMessage }) => req.headers.origin === undefined && req.headers.authorization === `Bearer ${key}`,
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') { server.close(); throw new Error('无法开启 Codex 终端连接。'); }

  let closePair: (() => void) | undefined;
  let closed = false;
  server.on('connection', tui => {
    if (closePair || closed) { tui.terminate(); return; }
    const backend = new WebSocket(upstream, { handshakeTimeout: 3000, maxPayload: MAX_BUFFER_BYTES });
    const queue: Array<{ raw: RawData; binary: boolean }> = [];
    let queuedBytes = 0;
    let bound = false;
    let version = 0;
    let pendingSwitch: Message['id'];
    let reading = false;
    const bind = (next: boolean) => {
      version++;
      bound = next;
      if (!next) report(null, 'unknown');
      else void refresh();
    };
    const refresh = async () => {
      if (!bound || reading) return;
      reading = true;
      const requested = version;
      try {
        const result = await read();
        if (bound && requested === version) report(threadId, codexThreadActivity(result, threadId));
      } catch {
        if (bound && requested === version) report(null, 'unknown');
      } finally { reading = false; }
    };
    const timer = setInterval(() => { void refresh(); }, 700);
    timer.unref();
    const finish = () => {
      if (closePair !== finish) return;
      closePair = undefined;
      clearInterval(timer);
      bind(false);
      tui.terminate();
      backend.terminate();
    };
    closePair = finish;
    const forward = (peer: WebSocket, raw: RawData, binary: boolean) => {
      if (peer.readyState !== WebSocket.OPEN || peer.bufferedAmount > MAX_BUFFER_BYTES) { finish(); return; }
      peer.send(raw, { binary }, error => { if (error) finish(); });
    };
    const parse = (raw: RawData): Message | undefined => {
      try { return JSON.parse(String(raw)) as Message; } catch { return undefined; }
    };
    tui.on('message', (raw, binary) => {
      const message = parse(raw);
      if (message?.method && THREAD_SWITCHES.has(message.method)) {
        pendingSwitch = message.id;
        bind(false);
      } else if ((message?.method === 'thread/unsubscribe' && message.params?.threadId === threadId) ||
        (message?.method === 'turn/start' && message.params?.threadId !== threadId)) {
        pendingSwitch = undefined;
        bind(false);
      }
      if (backend.readyState === WebSocket.CONNECTING) {
        queuedBytes += Array.isArray(raw) ? raw.reduce((total, part) => total + part.length, 0) : raw.byteLength;
        if (queuedBytes > MAX_BUFFER_BYTES) { finish(); return; }
        queue.push({ raw, binary });
      } else forward(backend, raw, binary);
    });
    backend.once('open', () => {
      for (const { raw, binary } of queue.splice(0)) forward(backend, raw, binary);
    });
    backend.on('message', (raw, binary) => {
      if (pendingSwitch !== undefined) {
        const message = parse(raw);
        if (message?.id === pendingSwitch && !message.method) {
          pendingSwitch = undefined;
          bind(!message.error && message.result?.thread?.id === threadId);
        }
      }
      forward(tui, raw, binary);
    });
    tui.once('close', finish).on('error', finish);
    backend.once('close', finish).on('error', finish);
  });
  return {
    endpoint: `ws://127.0.0.1:${address.port}`,
    key,
    close() {
      if (closed) return;
      closed = true;
      closePair?.();
      server.close();
    },
  };
}
