import { isDeepStrictEqual } from 'node:util';
import { convertToLlm, estimateTokens, serializeConversation, type ModelRuntime, type SessionBeforeCompactEvent } from '@earendil-works/pi-coding-agent';
import type { Context } from '@earendil-works/pi-ai';

type Stream = ModelRuntime['streamSimple'];
type Preparation = SessionBeforeCompactEvent['preparation'];
type CachePoint = { timestamp: number; expires: number; tokens: number };
type Recent = {
  points: Map<number, CachePoint>;
  model: Parameters<Stream>[0];
  context: Context;
  retention: 'long' | 'short' | undefined;
  expires: number;
  scope: string;
};

/** 只替换 Pi 确认要摘要的消息。用完整序列化结果匹配边界，历史中的同名标签不会截断指令。 */
function reusePrefix(cached: Recent, request: Context, prep: Preparation): Context | undefined {
  const recent = cached.context;
  const [policy, user] = request.messages;
  if (request.messages.length !== 2 || policy?.role !== 'system' || typeof policy.content !== 'string' ||
      user?.role !== 'user' || !Array.isArray(user.content) || user.content.length !== 1 ||
      user.content[0]?.type !== 'text') return;
  const body = user.content[0].text;
  const split = body.startsWith('# Conversation\n');
  if (split && !prep.isSplitTurn) return;
  const history = convertToLlm(prep.messagesToSummarize);
  const turn = split ? convertToLlm(prep.turnPrefixMessages) : [];
  const target = split ? turn : history;
  if (!target.length) return;
  const serialized = serializeConversation(target);
  const head = split ? `# Conversation\n${serialized}\n\n# Instructions\n`
    : `<conversation>\n${serialized}\n</conversation>\n\n`;
  if (!body.startsWith(head)) return;
  const previous = prep.previousSummary ? convertToLlm([{
    role: 'compactionSummary', summary: prep.previousSummary, tokensBefore: 0, timestamp: 0,
  }]) : [];
  const expected = [...previous, ...history, ...turn];
  // 工作会话的 context 扩展在历史前注入一条目录范围说明。系统消息含工具声明，保留原位置。
  let scope = true;
  let matched = 0;
  for (const [i, message] of recent.messages.entries()) {
    if (message.role === 'system') continue;
    if (scope) {
      if (message.role !== 'user') return;
      scope = false;
      continue;
    }
    const entry = expected[matched];
    if (!entry || !isDeepStrictEqual(message, matched === 0 && previous.length
      ? { ...entry, timestamp: message.timestamp } : entry)) return;
    if (++matched !== expected.length) continue;
    // 缓存断点在发起生成时的最后一条输入上，随后生成的 assistant 尚未写入该断点。
    const boundary = message.role === 'assistant' ? i - 1 : i;
    const point = cached.points.get(boundary);
    if (!point || point.expires <= Date.now() || point.timestamp !== recent.messages[boundary]?.timestamp) return;
    const messages = recent.messages.slice(0, i + 1);
    const focus = split ? '只总结最后一轮用户请求及其后续进展。更早的对话仅供参考。' : '';
    let instructions = body.slice(head.length);
    if (!split && prep.previousSummary) {
      const old = `<previous-summary>\n${prep.previousSummary}\n</previous-summary>\n\n`;
      if (!instructions.startsWith(old)) return;
      instructions = '对话开头的压缩摘要就是 previous-summary。\n' + instructions.slice(old.length);
    }
    const text = `${policy.content}\n这是上下文压缩请求。不要调用工具。\n${focus}\n${instructions}`;
    messages.push({ ...user, content: [{ type: 'text', text }] });
    // 拆分时第二次请求可能只需总结几句话。按模型配置估算，避免为此重读很长的历史。
    const cost = cached.model.cost;
    const tail = messages.slice(boundary + 1).reduce((sum, m) => sum + estimateTokens(m), 0);
    if (cost.input > 0 && cost.cacheRead > 0 &&
        point.tokens * cost.cacheRead + tail * Math.max(cost.input, cost.cacheWrite) >=
        (estimateTokens(policy) + estimateTokens(user)) * cost.input) return;
    return { ...recent, messages };
  }
}

/** 每个会话仅保留最近一次已发送的 Claude 上下文，不保存认证参数。 */
export function claudeCompactionPrefix(runtime: ModelRuntime, sessionId: string, scope: () => string) {
  let preparations = new WeakMap<AbortSignal, { prep: Preparation; cached: Recent }>();
  let recent: Recent | undefined;
  const stream: Stream = (model, context, options) => {
    const send = () => runtime.streamSimple(model, context, options);
    const pending = options?.signal && preparations.get(options.signal);
    const claude = model.api === 'anthropic-messages' && /claude/i.test(model.id);
    if (!pending) {
      if (options?.sessionId !== sessionId) return send();
      const last = recent;
      recent = undefined;
      if (!claude || options.cacheRetention === 'none') return send();
      const directories = scope();
      const points = last?.scope === directories && last.model.id === model.id &&
        last.model.provider === model.provider && last.model.baseUrl === model.baseUrl &&
        last.context.messages.length < context.messages.length ? last.points : new Map<number, CachePoint>();
      const current: Recent = { model, context, points, retention: options.cacheRetention, expires: 0, scope: directories };
      recent = current;
      const start = Date.now();
      const result = send();
      void result.result().then(({ usage, stopReason }) => {
        if (stopReason !== 'error' && stopReason !== 'aborted' && (usage.cacheRead || usage.cacheWrite)) {
          current.expires = start + (usage.cacheWrite1h || current.retention === 'long' ? 60 : 5) * 60_000;
          const index = context.messages.length - 1;
          const end = context.messages[index];
          if (end) points.set(index, { timestamp: end.timestamp, expires: current.expires, tokens: usage.cacheRead + usage.cacheWrite });
        }
      }, () => {});
      return result;
    }
    const { prep, cached } = pending;
    if (!claude || cached.expires <= Date.now() || cached.scope !== scope() ||
        cached.model.id !== model.id || cached.model.provider !== model.provider ||
        cached.model.baseUrl !== model.baseUrl || options.signal?.aborted) return send();
    const reused = reusePrefix(cached, context, prep);
    if (!reused) return send();
    const { cacheRetention: _, ...rest } = options;
    const result = runtime.streamSimple(model, reused, {
      ...rest, sessionId, ...(cached.retention ? { cacheRetention: cached.retention } : {}),
    });
    // Pi 的压缩流程只读取 result()，不执行工具。无效摘要退回原请求，两次调用各自记账。
    const checked = result.result().then(reply => {
      if (options.signal?.aborted || reply.stopReason === 'aborted') return reply;
      if (reply.stopReason === 'stop' && !reply.content.some(b => b.type === 'toolCall') &&
          reply.content.some(b => b.type === 'text' && b.text.trim())) return reply;
      preparations.delete(options.signal!);
      return send().result();
    });
    return new Proxy(result, { get: (target, key) => key === 'result' ? () => checked : Reflect.get(target, key) });
  };
  return {
    runtime: new Proxy(runtime, { get: (target, key) => key === 'streamSimple' ? stream : Reflect.get(target, key) }),
    beforeCompact(event: SessionBeforeCompactEvent) {
      if (recent && event.reason !== 'overflow') {
        preparations.set(event.signal, { prep: event.preparation, cached: recent });
      }
      recent = undefined;
    },
    reset() { recent = undefined; preparations = new WeakMap(); },
  };
}
