import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { NativeSearchEvidence } from '@multivac/contracts';
import { Guard } from 'typebox/guard';
import { publicWebUrl } from '../../application/web-access-service.js';
import type { RequestId, SearchActivity } from '../../modules/web/native-search.js';

const object = Guard.IsObjectNotArray;
export type SearchStop = AssistantMessage['stopReason'] | 'exception';

function cleanTools(tools: unknown) {
  if (!Array.isArray(tools)) throw new Error('Responses 工具列表格式无效。');
  return tools.filter(tool => {
    if (!object(tool) || typeof tool.type !== 'string' || (tool.type === 'function' && typeof tool.name !== 'string')) {
      throw new Error('Responses 工具声明格式无效。');
    }
    return tool.type !== 'web_search' && tool.name !== 'web_search';
  });
}

export function injectSearch(payload: unknown, enabled: boolean) {
  if (!object(payload) || !Array.isArray(payload.input)) throw new Error('Responses 请求格式无效。');
  const tools = payload.tools === undefined ? [] : cleanTools(payload.tools);
  if (enabled) tools.push({ type: 'web_search' });
  const input = payload.input.flatMap((item: unknown) => {
    if (!object(item)) throw new Error('Responses 输入格式无效。');
    if (item.type !== 'additional_tools' && item.type !== 'tool_search_output') return [item];
    const filtered = cleanTools(item.tools);
    return filtered.length || item.type === 'tool_search_output' ? [{ ...item, tools: filtered }] : [];
  });
  return { ...payload, tools, input };
}

/** 引用属于整条回答，不把它们强行分给某个搜索项。 */
export function responsesNativeSearch(id: RequestId, publish: (event: SearchActivity) => void) {
  const evidence: NativeSearchEvidence = { queries: [], citations: [], truncated: false };
  const calls = new Map<string, boolean>();
  const indices = new Map<number, string>();
  let started = false, failed = false, completed = false, settled = false;
  function start() {
    if (started) return;
    started = true;
    publish({ phase: 'started', id });
  }
  function text(value: unknown, max: number) {
    if (typeof value !== 'string') return '';
    const clean = value.trim();
    if (clean.length > max) evidence.truncated = true;
    return clean.slice(0, max).replace(/[\uD800-\uDBFF]$/u, '');
  }
  function citation(value: unknown) {
    if (!object(value) || value.type !== 'url_citation' || typeof value.url !== 'string') return;
    let url: string;
    try { url = publicWebUrl(value.url); } catch { return; }
    if (evidence.citations.some(item => item.url === url)) return;
    if (url.length > 2048 || evidence.citations.length >= 20) { evidence.truncated = true; return; }
    const title = text(value.title, 200);
    evidence.citations.push({ url, ...(title ? { title } : {}) });
    start();
  }
  function item(value: unknown, index: unknown) {
    if (!object(value)) return;
    if (value.type === 'message' && Array.isArray(value.content)) {
      for (const part of value.content) if (object(part) && part.type === 'output_text' && Array.isArray(part.annotations)) part.annotations.forEach(citation);
    }
    if (value.type !== 'web_search_call') return;
    start();
    const slot = typeof index === 'number' ? index : -1;
    const prior = indices.get(slot);
    const key = typeof value.id === 'string' ? `id:${value.id}` : prior ?? `index:${slot}`;
    const done = value.status === 'completed' || calls.get(key) || (prior?.startsWith('index:') && calls.get(prior));
    if (prior?.startsWith('index:')) calls.delete(prior);
    indices.set(slot, key);
    calls.set(key, Boolean(done));
    if (['failed', 'cancelled', 'incomplete'].includes(String(value.status))) failed = true;
    if (!object(value.action)) return;
    const { query, queries } = value.action;
    for (const raw of [query, ...(Array.isArray(queries) ? queries : [])]) {
      const q = text(raw, 256);
      if (!q || evidence.queries.includes(q)) continue;
      if (evidence.queries.length >= 8) { evidence.truncated = true; break; }
      evidence.queries.push(q);
    }
  }
  function observe(event: unknown) {
    if (settled || !object(event) || typeof event.type !== 'string') return;
    if (/^response\.web_search_call\.(in_progress|searching|completed|failed)$/u.test(event.type)) {
      item({ type: 'web_search_call', id: event.item_id, status: event.type.split('.').at(-1) }, event.output_index);
    } else if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') item(event.item, event.output_index);
    else if (event.type === 'response.output_text.annotation.added') citation(event.annotation);
    else if (['response.completed', 'response.incomplete', 'response.failed', 'response.cancelled'].includes(event.type) && object(event.response)) {
      const response = event.response;
      completed = event.type === 'response.completed' && response.status === 'completed';
      if (Array.isArray(response.output)) response.output.forEach(item);
      const usage = object(response.usage) && response.usage.server_tool_use;
      if (object(usage)) for (const key of ['tool_search', 'tool_fetch'] as const) {
        const count = usage[key];
        if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) (evidence.usage ??= {})[key] = count;
      }
    }
  }
  function finish(reason: SearchStop, limit: number): number {
    if (settled || !started) return 0;
    settled = true;
    const end = (outcome: 'aborted' | 'failed' | 'unknown') => { publish({ phase: 'ended', id, outcome }); return 0; };
    if (reason === 'aborted') return end('aborted');
    if (failed || reason === 'error' || reason === 'exception') return end('failed');
    if (!completed && (!calls.size || [...calls.values()].some(done => !done))) return end('unknown');
    const size = () => Buffer.byteLength(JSON.stringify(evidence));
    while (size() > Math.min(limit, 16384)) {
      evidence.truncated = true;
      if (evidence.citations.length) evidence.citations.pop();
      else if (evidence.queries.length) evidence.queries.pop();
      else if (evidence.usage) delete evidence.usage;
      else return end('unknown');
    }
    publish({ phase: 'ended', id, outcome: 'completed', result: { refs: [], nativeSearch: evidence,
      summary: calls.size ? '模型原生网页搜索' : '模型返回的网页引用' } });
    return size();
  }
  return { observe, finish };
}
