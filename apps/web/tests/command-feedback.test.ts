import assert from 'node:assert/strict';
import test from 'node:test';
import type { AssistantPublicEvent } from '@multivac/contracts';
import { progressFeedback } from '../src/features/assistant/command-feedback.js';

const base = {
  cursor: '1', eventId: 'compaction', assistantSessionId: 'session',
  commandId: 'command', occurredAt: '2026-10-26T00:00:00.000Z',
};

function ended(status: 'succeeded' | 'failed' | 'cancelled', willRetry: boolean): AssistantPublicEvent {
  return { ...base, type: 'assistant.compaction.ended', data: { reason: 'threshold', status, willRetry } };
}

test('上下文压缩开始时仍展示压缩过程', () => {
  assert.deepEqual(progressFeedback({ ...base, type: 'assistant.compaction.started', data: { reason: 'threshold' } }), {
    phase: 'compaction', message: '正在压缩会话上下文',
  });
});

test('上下文压缩取消不显示完成，也不提前终结所属运行', () => {
  for (const willRetry of [false, true]) {
    assert.deepEqual(progressFeedback(ended('cancelled', willRetry)), {
      phase: 'processing', message: '会话上下文压缩已取消，继续等待运行结果',
    });
  }
});

test('上下文压缩失败继续等待所属运行的最终结果', () => {
  for (const willRetry of [false, true]) {
    assert.deepEqual(progressFeedback(ended('failed', willRetry)), {
      phase: 'processing', message: '会话上下文压缩失败，继续等待运行结果',
    });
  }
});

test('仅成功压缩显示完成，压缩完成不代表所属运行完成', () => {
  assert.deepEqual(progressFeedback(ended('succeeded', false)), {
    phase: 'processing', message: '上下文压缩完成',
  });
});

test('自动重试说明原因、等待时长与次数', () => {
  assert.deepEqual(progressFeedback({ ...base, type: 'assistant.retry.started', data: { scope: 'run', attempt: 2, maxAttempts: 3, delayMs: 4_000, reason: 'network' } }), {
    phase: 'retry', message: '网络连接异常，4 秒后进行第 2/3 次重试',
  });
  assert.deepEqual(progressFeedback({ ...base, type: 'assistant.retry.started', data: { scope: 'summarization', attempt: 1, maxAttempts: 3, delayMs: 2_000, reason: 'rate_limit' } }), {
    phase: 'retry', message: '压缩上下文时模型服务限流或繁忙，2 秒后进行第 1/3 次重试',
  });
});

test('早期重试事件缺少原因与等待时长时只说明次数', () => {
  assert.deepEqual(progressFeedback({ ...base, type: 'assistant.retry.started', data: { scope: 'run', attempt: 1, maxAttempts: 2 } }), {
    phase: 'retry', message: '模型请求失败，正在进行第 1/2 次重试',
  });
});

test('重试结束按结果说明，失败不提示继续处理', () => {
  const retryEnded = (outcome: 'succeeded' | 'failed' | 'cancelled' | 'unknown'): AssistantPublicEvent =>
    ({ ...base, type: 'assistant.retry.ended', data: { scope: 'run', attempt: 3, outcome } });
  assert.deepEqual(progressFeedback(retryEnded('succeeded')), { phase: 'processing', message: '重试成功，继续处理' });
  assert.deepEqual(progressFeedback(retryEnded('failed')), { phase: 'retry', message: '已重试 3 次仍未成功' });
  assert.deepEqual(progressFeedback(retryEnded('cancelled')), { phase: 'processing', message: '重试已取消' });
});
