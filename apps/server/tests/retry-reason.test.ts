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
    ['request to https://provider.invalid/token failed, reason:', 'network'],
    ['upstream connect', 'network'],
    ["Claude Code's stream from Anthropic was cut short after the reply had begun", 'network'],
    ['pending stream has been canceled', 'network'],
    ['502 Bad Gateway', 'server'],
    ['Service temporarily unavailable', 'server'],
    ['subscription_sharing_usage_unavailable', 'server'],
    ['subscription_sharing_user_unavailable', 'server'],
    ['Retry delay exceeds maximum allowed', 'unknown'],
    ['you can retry your request', 'unknown'],
    ['try your request again', 'unknown'],
    ['please retry your request', 'unknown'],
    ['something odd', 'unknown'],
    [undefined, 'unknown'],
  ];
  for (const [message, reason] of cases) assert.equal(classifyRetryReason(message), reason, message);
});
