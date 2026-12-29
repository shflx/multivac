import assert from 'node:assert/strict';
import test from 'node:test';
import type { AssistantMessageView, AssistantRunTraceView, AssistantSessionPageResponse } from '@multivac/contracts';
import { loadInitialWindow } from '../src/features/assistant/session-history.js';
import { loadStreamingHistory } from '../src/features/assistant/streaming-messages.js';

test('空会话首轮回复先开始流式时，历史回读保留前面的用户消息', async () => {
  const user: AssistantMessageView = { id: 'user', runtimeEntryId: 'user', runtimeSessionId: 'runtime', role: 'user', text: '首问', createdAt: '2026-05-01T00:00:00Z' };
  const reply: AssistantMessageView = { ...user, id: 'reply', runtimeEntryId: 'reply', runtimeMessageId: 'reply', role: 'assistant', text: '回答' };
  const page: AssistantSessionPageResponse = { assistantSessionId: 'session', runtimeSessionId: 'runtime', messages: [user, reply], hasMore: false, nextBefore: null, cursor: 'reply', eventCursor: '9' };
  const snapshot = await loadStreamingHistory([{ ...reply, id: 'stream', streamCursor: 8 }], page, async () => { throw new Error('不应分页'); }, () => true);
  assert.deepEqual(snapshot.page.messages, [user, reply]);
  assert.equal(snapshot.page.hasMore, false);
});

function historyPages() {
  const createdAt = '2026-05-01T00:00:00Z';
  const message = (id: string): AssistantMessageView => ({
    id, runtimeEntryId: id, runtimeSessionId: 'runtime', role: 'user', text: id, createdAt,
  });
  const failed: AssistantRunTraceView = {
    commandId: 'failed', cursor: '17', status: 'failed', error: { code: 'AUTH', message: '认证失败' },
    entries: [], thinkingTruncated: false, startedAt: createdAt, endedAt: createdAt,
  };
  const recent: AssistantRunTraceView = {
    commandId: 'recent', cursor: '21', status: 'succeeded',
    entries: [], thinkingTruncated: false, startedAt: createdAt, endedAt: createdAt,
  };
  const latest: AssistantSessionPageResponse = {
    assistantSessionId: 'session', runtimeSessionId: 'runtime', messages: [message('new')],
    cursor: 'head', eventCursor: '21', hasMore: true, nextBefore: 'new', runTraces: [recent],
  };
  const oldest = message('old');
  // 旧失败已不在最近运行列表中，只有包含该轮提问的中间页带回它。分页期间还能发生新事件。
  const readEarlier = async (before: string): Promise<AssistantSessionPageResponse> => {
    if (before === 'new') return {
      ...latest, messages: [message('middle')], nextBefore: 'middle', eventCursor: '22',
      runTraces: [failed, recent, { ...recent, commandId: 'future', cursor: '22' }],
    };
    assert.equal(before, 'middle');
    return { ...latest, messages: [oldest], hasMore: false, nextBefore: null };
  };
  return { latest, readEarlier, oldest, failed, recent };
}

test('恢复阅读位置时保留中间页独有的失败轨迹，重复轨迹去重且不越过首屏水位', async () => {
  const { latest, readEarlier, oldest, failed, recent } = historyPages();
  const page = await loadInitialWindow({
    draft: '', anchorEntryId: oldest.runtimeEntryId, anchorOffsetPx: 0, quote: null, revision: 1,
  }, latest, readEarlier, () => true);
  assert.deepEqual(page?.messages.map(message => message.id), ['old', 'middle', 'new']);
  assert.deepEqual(page?.runTraces, [failed, recent]);
  assert.equal(page?.eventCursor, latest.eventCursor);
  assert.equal(page?.nextBefore, null);
});

test('回读连续历史时保留每页补充的轨迹，后续事件仍由事件流处理', async () => {
  const { latest, readEarlier, oldest, failed, recent } = historyPages();
  const { page } = await loadStreamingHistory([oldest], latest, readEarlier, () => true);
  assert.deepEqual(page.messages.map(message => message.id), ['old', 'middle', 'new']);
  assert.deepEqual(page.runTraces, [failed, recent]);
  assert.equal(page.eventCursor, latest.eventCursor);
  assert.equal(page.hasMore, false);
});

test('阅读位置补页遇到不同会话时拒绝混入消息与轨迹', async () => {
  const { latest, readEarlier, oldest } = historyPages();
  for (const changed of [{ runtimeSessionId: 'other' }, { assistantSessionId: 'other' }]) {
    await assert.rejects(loadInitialWindow({
      draft: '', anchorEntryId: oldest.runtimeEntryId, anchorOffsetPx: 0, quote: null, revision: 1,
    }, latest, async before => ({ ...await readEarlier(before), ...changed }), () => true), /历史分页会话身份已变化/);
  }
});
