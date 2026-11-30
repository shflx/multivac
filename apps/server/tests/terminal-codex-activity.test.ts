import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket, { WebSocketServer } from 'ws';
import type { TerminalAgentActivity } from '@multivac/contracts';
import { relayCodexTerminal } from '../src/runtime/executors/codex-terminal-activity.js';

test('Codex 活动需核对 TUI 线程，读取失败与线程切换时降级', async () => {
  const upstream = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(upstream, 'listening');
  upstream.on('connection', socket => {
    socket.on('message', (raw, binary) => {
      assert.equal(binary, false);
      const { id, params } = JSON.parse(String(raw));
      socket.send(JSON.stringify({ id, result: { thread: { id: params.threadId } } }));
    });
  });
  const address = upstream.address() as { port: number };
  const states: TerminalAgentActivity[] = [];
  let status: unknown = { type: 'idle' };
  let unavailable = false;
  let delayedRead: ((status: unknown) => void) | undefined;
  let holdRead = false;
  const relay = await relayCodexTerminal(`ws://127.0.0.1:${address.port}`, 'bound', async () => {
    if (unavailable) throw new Error('disconnected');
    const current = holdRead ? await new Promise(resolve => { delayedRead = resolve; }) : status;
    return { thread: { id: 'bound', status: current } };
  }, (_id, state) => states.push(state));
  const headers = { authorization: `Bearer ${relay.key}` };
  const socket = new WebSocket(relay.endpoint, { headers });
  const waitFor = async (state: TerminalAgentActivity) => {
    for (let count = 0; count < 120 && states.at(-1) !== state; count++) await sleep(20);
    assert.equal(states.at(-1), state);
  };
  const select = async (threadId: string, method = 'thread/resume') => {
    socket.send(JSON.stringify({ id: 7, method, params: { threadId } }));
    await once(socket, 'message');
  };
  try {
    await once(socket, 'open');
    assert.deepEqual(states, []);
    const browser = new WebSocket(relay.endpoint, { origin: 'http://127.0.0.1', headers });
    assert.match(String((await once(browser, 'error'))[0]), /401/);
    await select('bound');
    await waitFor('idle');
    status = { type: 'active', activeFlags: [] };
    await waitFor('processing');
    status = { type: 'active', activeFlags: ['waitingOnApproval'] };
    await waitFor('waiting');
    unavailable = true;
    await waitFor('unknown');
    unavailable = false;
    status = { type: 'active', activeFlags: ['waitingOnUserInput'] };
    await waitFor('waiting');
    holdRead = true;
    for (let count = 0; count < 100 && !delayedRead; count++) await sleep(20);
    await select('other', 'thread/start');
    delayedRead!({ type: 'idle' });
    await sleep(30);
    assert.equal(states.at(-1), 'unknown');
    holdRead = false;
    await select('bound');
    await waitFor('waiting');
    socket.close();
    await waitFor('unknown');
  } finally {
    socket.terminate();
    relay.close();
    for (const peer of upstream.clients) peer.terminate();
    upstream.close();
  }
});
