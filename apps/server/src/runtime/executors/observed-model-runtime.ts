import { piWebRequest, type WebBinding } from './pi-web-request.js';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Guard } from 'typebox/guard';
import { diagnosticError, type ExecutionDiagnostics, type ModelRequestObservation, type DiagnosticModel } from '../../application/execution-diagnostics.js';
import { idleGuardedFetch } from './model-stream-idle-guard.js';

/** 只记录白名单响应标识；不记录 URL 路径、查询参数、请求头或任意响应头。 */
function responseIds(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of ['x-request-id', 'request-id', 'openai-request-id', 'x-amzn-requestid', 'cf-ray']) {
    const value = headers.get(name);
    if (value && /^[A-Za-z0-9._:-]{1,200}$/.test(value) && !/^(sk-|Bearer)/i.test(value)) result[name] = value;
  }
  return result;
}

export function observedFetch(original: typeof fetch, observation: ModelRequestObservation): typeof fetch {
  return async (input, init) => {
    let host = 'unknown';
    try { host = new URL(input instanceof Request ? input.url : String(input)).host; } catch { /* 不记录原始无效 URL。 */ }
    const attempt = observation.fetchStarted(host);
    let response: Response;
    try { response = await original(input, init); }
    catch (error) { observation.record('model.http.failed', { attempt, ...diagnosticError(error) }); throw error; }
    observation.headers(attempt, response.status, responseIds(response.headers));
    const observeRead = async (read: () => Promise<ReadableStreamReadResult<Uint8Array>>) => {
      try {
        const chunk = await read();
        if (chunk.done) observation.record('model.http.body_ended', { attempt });
        else observation.body(chunk.value.byteLength);
        return chunk;
      } catch (error) { observation.record('model.http.body_failed', { attempt, ...diagnosticError(error) }); throw error; }
    };
    const observeCancel = async (cancel: () => Promise<unknown>) => {
      observation.record('model.http.body_cancel_requested', { attempt });
      try { const result = await cancel(); observation.record('model.http.body_cancelled', { attempt }); return result; }
      catch (error) { observation.record('model.http.body_cancel_failed', { attempt, ...diagnosticError(error) }); throw error; }
    };
    // 只代理 SDK 实际使用的 reader/iterator，不创建第二条流、不提前读取或改变背压。
    let observedBody: typeof response.body = null;
    return new Proxy(response, { get(target, property) {
      if (property === 'body' && target.body) return observedBody ??= new Proxy(target.body, { get(body, key) {
        if (key === 'getReader') return (...args: Parameters<ReadableStream<Uint8Array>['getReader']>) => {
          const reader = body.getReader(...args);
          return new Proxy(reader, { get(current, member) {
            if (member === 'read') return (...params: unknown[]) => observeRead(() => Reflect.apply(current.read, current, params));
            if (member === 'cancel') return (reason: unknown) => observeCancel(() => current.cancel(reason));
            const value = Reflect.get(current, member, current) as unknown;
            return typeof value === 'function' ? value.bind(current) : value;
          } });
        };
        if (key === Symbol.asyncIterator || key === 'values') return (...args: Parameters<ReadableStream<Uint8Array>['values']>) => {
          const iterator = body.values(...args);
          return { next: () => observeRead(() => iterator.next()),
            return: (reason?: unknown) => observeCancel(() => Reflect.apply(iterator.return!, iterator, [reason])),
            [Symbol.asyncIterator]() { return this; } };
        };
        const value = Reflect.get(body, key, body) as unknown;
        return typeof value === 'function' ? value.bind(body) : value;
      } });
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    } });
  };
}

/** 已验证支持 fetch 注入的协议；其他协议不注入，避免改变能力。 */
const FETCH_INJECTABLE_APIS = ['openai-responses', 'openai-completions', 'anthropic-messages'];

function responsesToolSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(responsesToolSchema);
  if (!Guard.IsObjectNotArray(schema)) return schema;
  const adapted = { ...schema };
  delete adapted.uniqueItems;
  // 只遍历子 Schema，避免把同名参数或示例数据中的字段当成 Schema 关键字。
  for (const key of ['properties', '$defs', 'definitions']) {
    const children = schema[key];
    if (Guard.IsObjectNotArray(children)) {
      adapted[key] = Object.fromEntries(Object.entries(children).map(([name, child]) => [name, responsesToolSchema(child)]));
    }
  }
  for (const key of ['items', 'anyOf', 'allOf', 'additionalProperties']) {
    if (Object.hasOwn(schema, key)) adapted[key] = responsesToolSchema(schema[key]);
  }
  return adapted;
}

type ModelContext = Parameters<ModelRuntime['stream']>[1];

function responsesContext(context: ModelContext): ModelContext {
  // Pi 1.5 可以在系统消息中增量声明工具。只改请求副本，保留本地校验与会话历史。
  const adaptTools = (tools: NonNullable<ModelContext['tools']>) => tools.map(tool => ({
    ...tool, parameters: responsesToolSchema(tool.parameters) as typeof tool.parameters,
  }));
  const messages = context.messages.map(message => message.role === 'system' && message.toolsAdded?.length
    ? { ...message, toolsAdded: adaptTools(message.toolsAdded) }
    : message);
  return { ...context, messages, ...(context.tools?.length ? { tools: adaptTools(context.tools) } : {}) };
}

function responsesToolStrictness(payload: unknown): unknown {
  if (!Guard.IsObjectNotArray(payload)) return payload;
  // Pi 可能省略 strict。为请求级和增量声明保留可选参数，同时保留显式严格模式。
  const adaptTools = (tools: unknown[]) => tools.map(tool =>
    Guard.IsObjectNotArray(tool) && tool.type === 'function' && tool.strict === undefined
      ? { ...tool, strict: false }
      : tool);
  return {
    ...payload,
    ...(Array.isArray(payload.tools) ? { tools: adaptTools(payload.tools) } : {}),
    ...(Array.isArray(payload.input) ? { input: payload.input.map((item: unknown) =>
      Guard.IsObjectNotArray(item) && (item.type === 'additional_tools' || item.type === 'tool_search_output') && Array.isArray(item.tools)
        ? { ...item, tools: adaptTools(item.tools) }
        : item) } : {}),
  };
}

/**
 * 代理仍从 getter 取得当前运行时；选模 activate/rollback 不改变观测身份或 SDK 调用语义。
 * 支持 fetch 注入的协议始终加流式空闲超时；执行诊断开启时再叠加传输观测。
 */
export function observedModelRuntime(current: () => ModelRuntime, sessionId: string, diagnostics?: ExecutionDiagnostics, web?: () => WebBinding | undefined): ModelRuntime {
  return new Proxy(current(), { get(_target, property) {
    const runtime = current();
    const value = Reflect.get(runtime, property, runtime) as unknown;
    if (['stream', 'streamSimple', 'complete', 'completeSimple'].includes(String(property)) && typeof value === 'function') {
      return (model: DiagnosticModel, original: ModelContext, rawOptions: Record<string, unknown> = {}) => {
        const runtime = current();
        const request = piWebRequest(web?.(), sessionId, property, model, original, rawOptions);
        const context = request?.context ?? original;
        const hasResponsesTools = model.api === 'openai-responses' &&
          (context.tools?.length || context.messages.some(message => message.role === 'system' && message.toolsAdded?.length));
        const requestContext = hasResponsesTools ? responsesContext(context) : context;
        const httpObserved = FETCH_INJECTABLE_APIS.includes(model.api ?? '');
        let options: Record<string, unknown> = httpObserved
          ? { ...rawOptions, fetch: idleGuardedFetch((rawOptions.fetch as typeof fetch | undefined) ?? globalThis.fetch) }
          : rawOptions;
        if (hasResponsesTools) {
          const onPayload = options.onPayload as ((payload: unknown, model: unknown) => unknown) | undefined;
          options.onPayload = async (payload: unknown, requestModel: unknown) => {
            const replacement = await onPayload?.(payload, requestModel);
            return responsesToolStrictness(replacement === undefined ? payload : replacement);
          };
        }
        if (request) options = { ...request.options(options) };
        const invoke = (args: Record<string, unknown>) => {
          try {
            const method: unknown = Reflect.get(runtime, property);
            if (typeof method !== 'function') throw new Error('模型运行方法不可用。');
            const result = method.call(runtime, model, requestContext, args);
            return request ? request.wrap(result) : result;
          } catch (error) { request?.finish('exception'); throw error; }
        };
        const observation = diagnostics?.enabled && diagnostics.beginRequest(sessionId, model, httpObserved);
        if (!observation) return invoke(options);
        const protocol = options.onProtocolEvent;
        const payload = options.onPayload as ((...args: unknown[]) => unknown) | undefined;
        const guardedFetch = options.fetch as typeof fetch | undefined;
        const observedOptions = { ...options,
          ...(model.api === 'openai-responses' ? { onProtocolEvent: (event: { type: string }) => { observation.protocolTerminal(event.type); if (typeof protocol === 'function') return protocol(event); } } : {}),
          onPayload: async (...args: unknown[]) => { const result = await payload?.(...args); observation.payloadReady(); return result; },
          // 观测包在空闲超时之外，超时中断会作为 body_failed 记录。
          ...(httpObserved && guardedFetch ? { fetch: observedFetch(guardedFetch, observation) } : {}),
        };
        try {
          const result = invoke(observedOptions);
          if (property === 'complete' || property === 'completeSimple') {
            return Promise.resolve(result).then(message => { observation.finish(message); return message; }, error => { observation.finish(undefined, error); throw error; });
          }
          // result() 不消费第二份流；等待已开始的迭代结束，避免终态先到而漏计队列中的输出。
          let iterating = false;
          let terminal: Parameters<typeof observation.finish> | undefined;
          const settle = (...args: Parameters<typeof observation.finish>) => {
            terminal = args;
            if (!iterating) observation.finish(...args);
          };
          void result.result().then(settle, (error: unknown) => settle(undefined, error));
          return new Proxy(result, { get(target, key) {
            if (key === Symbol.asyncIterator) return async function* () {
              iterating = true;
              try { for await (const event of target) { observation.event(event); yield event; } }
              finally { iterating = false; if (terminal) observation.finish(...terminal); }
            };
            const member = Reflect.get(target, key, target) as unknown;
            return typeof member === 'function' ? member.bind(target) : member;
          } });
        } catch (error) { observation.finish(undefined, error); throw error; }
      };
    }
    return typeof value === 'function' ? value.bind(runtime) : value;
  } });
}
