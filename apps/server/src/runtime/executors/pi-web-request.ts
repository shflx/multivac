import { randomUUID } from 'node:crypto';
import { getCurrentTools, type Context, type StreamOptions, type AssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { CoordinatorModelConfig } from '@multivac/contracts';
import { equalModelEndpoints } from '../../modules/sessions/model-selection-recovery.js';
import { routeSearch, type NativeSearchHost, type SearchActivity, type SearchLease, type RequestId } from '../../modules/web/native-search.js';
import { injectSearch, responsesNativeSearch, type SearchStop } from './responses-native-search.js';

export interface WebBinding {
  host: NativeSearchHost;
  piSessionId: string;
  selection: CoordinatorModelConfig;
  activeTools: readonly string[];
  publish(event: SearchActivity): void;
}

export function nativeCandidate(selection: CoordinatorModelConfig) {
  return selection.source === 'controlled' && selection.protocol === 'openai-responses' && selection.nativeWebSearch === true;
}

function withoutSearch(context: Context): Context {
  const keep = (tool: { name: string }) => tool.name !== 'web_search';
  const messages = context.messages.map(message => {
    if (message.role !== 'system') return message;
    const { toolsAdded, toolsRemoved, ...rest } = message;
    const added = toolsAdded?.filter(keep), removed = toolsRemoved?.filter(keep);
    return { ...rest, ...(added?.length ? { toolsAdded: added } : {}), ...(removed?.length ? { toolsRemoved: removed } : {}) };
  });
  return { ...context, messages, ...(context.tools ? { tools: context.tools.filter(keep) } : {}) };
}

type ActualModel = { provider?: string; id?: string; api?: string; baseUrl?: string };
export function piWebRequest(binding: WebBinding | undefined, sessionId: string, method: PropertyKey,
  model: ActualModel, context: Context, raw: StreamOptions) {
  if (!binding || method !== 'streamSimple' || raw.sessionId !== binding.piSessionId || !raw.signal || !binding.activeTools.includes('web_search')) return;
  const incremental = context.messages.some(m => m.role === 'system' && (m.toolsAdded || m.toolsRemoved));
  const tools = incremental ? getCurrentTools(context.messages) : context.tools;
  if (!tools?.some(tool => tool.name === 'web_search')) return;
  const { selection, host } = binding;
  if (!nativeCandidate(selection)) return;
  function verify(actual: ActualModel) {
    if (actual.provider !== selection.provider || actual.id !== selection.modelId || actual.api !== selection.protocol ||
        !actual.baseUrl || !selection.resolvedEndpoint || !equalModelEndpoints(actual.baseUrl, selection.resolvedEndpoint)) {
      throw new Error('托管搜索模型与已核实的选择不匹配。');
    }
  }
  verify(model);
  const id: RequestId = `native-web:${randomUUID()}`;
  const adapter = responsesNativeSearch(id, binding.publish);
  const controller = new AbortController();
  const signal = AbortSignal.any([raw.signal, controller.signal]);
  const abort = () => controller.abort();
  let lease: SearchLease | undefined, finished = false;
  function finish(reason: SearchStop) {
    if (finished) return;
    finished = true;
    let bytes = 0;
    try {
      if (!lease) return;
      if (signal.aborted) adapter.finish('aborted', 0);
      else {
        try { bytes = adapter.finish(reason, lease.check()); }
        catch (error) { adapter.finish('exception', 0); throw error; }
      }
    } finally {
      lease?.signal.removeEventListener('abort', abort);
      if (reason === 'exception') abort();
      lease?.settle(bytes);
    }
  }
  function options(base: StreamOptions): StreamOptions {
    return { ...base, signal, maxRetries: 0,
      onPayload: async (payload, actual) => {
        verify(actual);
        const replacement = await base.onPayload?.(payload, actual);
        const enabled = routeSearch('responses-opt-in', await host.flags()).kind === 'native';
        signal.throwIfAborted();
        if (finished || lease) throw new Error('托管搜索请求已处理。');
        const body = injectSearch(replacement === undefined ? payload : replacement, enabled);
        if (enabled) {
          lease = host.acquire(sessionId, id, signal);
          lease.signal.addEventListener('abort', abort, { once: true });
          lease.check();
        }
        return body;
      },
      fetch: (input, init) => {
        signal.throwIfAborted();
        lease?.check();
        const sdk = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        return (base.fetch ?? globalThis.fetch)(input, { ...init, signal: sdk ? AbortSignal.any([sdk, signal]) : signal });
      },
      onProviderStreamEvent: async (event, actual) => {
        await base.onProviderStreamEvent?.(event, actual);
        if (lease && !finished) { signal.throwIfAborted(); lease.check(); adapter.observe(event); }
      },
    };
  }
  function wrap(stream: AssistantMessageEventStream) {
    let iterating = false;
    const result = stream.result().then(message => {
      if (!iterating) finish(message.stopReason);
      return message;
    }, error => { finish('exception'); throw error; });
    void result.catch(() => {});
    return new Proxy(stream, { get(target, key) {
      if (key === 'result') return () => result;
      if (key === Symbol.asyncIterator) return async function* () {
        iterating = true;
        try {
          for await (const event of target) {
            if (event.type === 'done') finish(event.message.stopReason);
            if (event.type === 'error') finish(event.error.stopReason);
            yield event;
          }
        } finally { finish('exception'); }
      };
      const member = Reflect.get(target, key, target) as unknown;
      return typeof member === 'function' ? member.bind(target) : member;
    } });
  }
  return { context: withoutSearch(context), options, wrap, finish };
}
