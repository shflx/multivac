import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyRetryReason } from '../src/runtime/executors/retry-reason.js';

test('classifyRetryReason 把常见瞬时错误归入公开原因类别', () => {
  const cases: Array<[string | undefined, ReturnType<typeof classifyRetryReason>]> = [
    ['429 Too Many Requests', 'rate_limit'],
    ['concurrency limit exceeded for account', 'rate_limit'],
    ['overloaded_error: Overloaded', 'rate_limit'],
    ['fetch failed', 'network'],
    ['getaddrinfo ENOTFOUND api.example.com', 'network'],
    ['upstream_stream_read_error: Upstream response stream was interrupted', 'network'],
    ['Request timed out.', 'network'],
    ['502 Bad Gateway', 'server'],
    ['Service temporarily unavailable', 'server'],
    ['something odd', 'unknown'],
    [undefined, 'unknown'],
  ];
  for (const [message, reason] of cases) assert.equal(classifyRetryReason(message), reason, message);
});
