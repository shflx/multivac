import assert from 'node:assert/strict';
import test from 'node:test';
import type { AssistantMessageView, AssistantSessionPageResponse } from '@multivac/contracts';
import { loadStreamingHistory } from '../src/features/assistant/streaming-messages.js';

test('空会话首轮回复先开始流式时，历史回读保留前面的用户消息', async () => {
  const user: AssistantMessageView = { id: 'user', runtimeEntryId: 'user', runtimeSessionId: 'runtime', role: 'user', text: '首问', createdAt: '2026-05-01T00:00:00Z' };
  const reply: AssistantMessageView = { ...user, id: 'reply', runtimeEntryId: 'reply', runtimeMessageId: 'reply', role: 'assistant', text: '回答' };
  const page: AssistantSessionPageResponse = { assistantSessionId: 'session', runtimeSessionId: 'runtime', messages: [user, reply], hasMore: false, nextBefore: null, cursor: 'reply', eventCursor: '9' };
  const snapshot = await loadStreamingHistory([{ ...reply, id: 'stream', streamCursor: 8 }], page, async () => { throw new Error('不应分页'); }, () => true);
  assert.deepEqual(snapshot.page.messages, [user, reply]);
  assert.equal(snapshot.page.hasMore, false);
});
