import type { CoordinatorRetryReason } from '@multivac/contracts';

/**
 * 把 Pi 自动重试时的原始错误文本归入少数几个原因类别，供界面说明“为什么在重试”。
 *
 * 原始错误可能带 Provider 细节，不进入公共事件；这里只做关键词归类，
 * 是否可重试仍由 Pi（及 gateway-retryable-errors）判定，归类不影响重试行为。
 * 按“限流 → 网络 → 服务端”的顺序匹配：429、并发限制等先于泛化的 upstream/5xx 关键词。
 */

const RATE_LIMIT_PATTERN = /rate.?limit|too many requests|(?<![a-z0-9])429(?![a-z0-9])|concurrency.?limit|overloaded|server_busy|currently busy|at capacity|high demand|ResourceExhausted/i;

const NETWORK_PATTERN = /network|connection|socket|fetch failed|ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|getaddrinfo|timed? out|timeout|other side closed|stream was interrupted|stream_read_error|http\/?2|stream (?:ended|disconnected)|ended without|reset before headers|websocket|terminated|request to \S+ failed, reason:|upstream.?connect|cut short after the reply had begun|pending stream has been canceled/i;

const SERVER_PATTERN = /(?<![a-z0-9])5\d\d(?![a-z0-9])|server.?error|internal.?error|service.?(?:is.?)?(?:temporarily.?)?unavailable|temporarily unavailable|upstream|provider.?returned|subscription_sharing_(?:usage|user)_unavailable/i;

export function classifyRetryReason(errorMessage: string | undefined): CoordinatorRetryReason {
  if (!errorMessage) return 'unknown';
  if (RATE_LIMIT_PATTERN.test(errorMessage)) return 'rate_limit';
  if (NETWORK_PATTERN.test(errorMessage)) return 'network';
  if (SERVER_PATTERN.test(errorMessage)) return 'server';
  return 'unknown';
}
