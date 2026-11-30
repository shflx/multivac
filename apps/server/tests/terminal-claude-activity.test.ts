import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { TerminalAgentActivity } from '@multivac/contracts';
import { nativeClaudeActivity } from '../src/runtime/executors/claude-code-activity.js';

test('Claude hooks：核对身份、权限提示、解除信号、中断与切换', () => {
  const session = randomUUID();
  const states: TerminalAgentActivity[] = [];
  const tracker = nativeClaudeActivity(session, (_id, state) => states.push(state))!;
  const { hooks } = JSON.parse(tracker.settings);
  const send = (name: string, payload: Record<string, unknown> = {}) => {
    const stdout = execFileSync('/bin/sh', ['-c', hooks[name][0].hooks[0].command], { input: JSON.stringify({ hook_event_name: name, session_id: session, ...payload, prompt: '仅在 CLI 内读取' }) });
    assert.equal(stdout.length, 0);
    tracker.input('');
  };
  try {
    send('SessionStart');
    send('UserPromptSubmit');
    send('Notification', { notification_type: 'permission_prompt' });
    tracker.input('\r');
    send('PostToolUse');
    send('Stop');
    send('UserPromptSubmit');
    tracker.input('\x03');
    send('Stop');
    send('UserPromptSubmit');
    send('SessionEnd');
    send('SessionStart', { session_id: randomUUID() });
    send('Stop');
    assert.deepEqual(states, ['idle', 'processing', 'waiting', 'unknown', 'processing', 'idle', 'processing', 'unknown', 'processing', 'unknown', 'unknown']);
  } finally { tracker.close(); }
});
