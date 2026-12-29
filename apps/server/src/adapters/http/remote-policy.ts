import type { IncomingMessage } from 'node:http';
import {
  ASSISTANT_EVENT_REPLAY_MAX_LIMIT, AssistantSessionQuerySchema, AssistantToolExecutionQuerySchema,
  DailyViewSchema, GLOBAL_ASSISTANT_SESSION_ID, InboxQuerySchema, InboxViewQuerySchema, TaskQuerySchema,
} from '@multivac/contracts';
import { checkSchema } from '../../modules/validation.js';
import type { DeviceScope, SessionScope } from './device-session-policy.js';
export type { DeviceScope, SessionScope } from './device-session-policy.js';

const scopes = new WeakMap<IncomingMessage, DeviceScope>();
export function markRemoteRequest(request: IncomingMessage, scope: DeviceScope): void { scopes.set(request, scope); }
export function deviceScope(request: IncomingMessage): DeviceScope | undefined { return scopes.get(request); }
export function isRemoteRequest(request: IncomingMessage): boolean { return scopes.has(request); }

const id = /^[A-Za-z0-9._:-]{1,128}$/u;
const cursor = /^(0|[1-9][0-9]*)$/u;
const positive = /^[1-9][0-9]*$/u;
const day = /^\d{4}-\d{2}-\d{2}$/u;
const image = /^[a-f0-9]{64}$/u;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;

/** 路径中的冒号可由客户端编码；不接受编码的固定路径、分隔符或二次转义。 */
function identifier(raw: string, max = 128): string | null {
  const value = raw.replace(/%3a/giu, ':');
  return value.length <= max && /^[A-Za-z0-9._:-]+$/u.test(value) ? value : null;
}

function listQuery(params: URLSearchParams, tasks: boolean): boolean {
  const query: Record<string, unknown> = Object.create(null);
  for (const [key, value] of params) {
    if (key === 'offset' || key === 'limit') {
      if (!cursor.test(value)) return false;
      query[key] = Number(value);
    } else if (tasks && ['humanOnly', 'topLevel', 'includeRelations'].includes(key)) {
      if (value !== 'true' && value !== 'false') return false;
      query[key] = value === 'true';
    } else query[key] = tasks && ['statuses', 'ids', 'excludeIds'].includes(key) ? value.split(',') : value;
  }
  return tasks ? checkSchema(TaskQuerySchema, query) : checkSchema(InboxQuerySchema, query) || checkSchema(InboxViewQuerySchema, query);
}

function only(params: URLSearchParams, ...keys: string[]): boolean {
  return [...params.keys()].every(key => keys.includes(key));
}

function dailyQuery(params: URLSearchParams): boolean {
  if (!only(params, 'view', 'offset', 'limit', 'zone', 'sinceDay', 'beforeDay')) return false;
  const offset = params.get('offset') ?? '0', limit = params.get('limit') ?? '50';
  return checkSchema(DailyViewSchema, params.get('view') ?? 'today') && cursor.test(offset) && Number.isSafeInteger(Number(offset)) &&
    positive.test(limit) && Number(limit) <= 100 && ['sinceDay', 'beforeDay'].every(key => !params.has(key) || day.test(params.get(key)!));
}

function conversation(method: string, path: string, params: URLSearchParams, kind: SessionScope['kind']): boolean {
  const get = method === 'GET', post = method === 'POST', writable = kind !== 'run';
  if (get && (path === 'session' || path === 'tools')) {
    if (!only(params, 'before', 'limit')) return false;
    const limit = params.get('limit');
    if (limit !== null && !positive.test(limit)) return false;
    const query = { ...(params.has('before') ? { before: params.get('before') } : {}), ...(limit ? { limit: Number(limit) } : {}) };
    return path === 'session' ? checkSchema(AssistantSessionQuerySchema, query) : checkSchema(AssistantToolExecutionQuerySchema, query);
  }
  if (get && path === 'events') {
    const after = params.get('after') ?? '', until = params.get('until') ?? '', limit = params.get('limit') ?? '1';
    return only(params, 'after', 'until', 'limit') && cursor.test(after) && cursor.test(until) &&
      Number.isSafeInteger(Number(until)) && Number(after) <= Number(until) && positive.test(limit) && Number(limit) <= ASSISTANT_EVENT_REPLAY_MAX_LIMIT;
  }
  if (params.size) return false;
  if (get && path.startsWith('tools/')) return !!identifier(path.slice(6), 512);
  if (!writable) return false;
  if (path === 'page-state') return get || method === 'PUT';
  if (get && (path === 'authorizations' || path === 'model-selection')) return true;
  if (get && path.startsWith('commands/')) return !!identifier(path.slice(9));
  if (post && (path === 'turns' || path === 'turns/current/cancel')) return true;
  const decision = /^authorizations\/([^/]+)\/decision$/u.exec(path);
  if (decision) return post && !!identifier(decision[1]!);
  if (kind !== 'global') return false;
  if (path === 'project-association') return get || method === 'PUT';
  if (path === 'model-selection/model') return post;
  return get && /^model-selection\/commands\/[A-Za-z0-9._:-]{1,128}$/u.test(path);
}

function resource(method: string, path: string, params: URLSearchParams, writable: boolean): boolean {
  if (path === 'images') return writable && method === 'POST' && !params.size;
  const picture = /^images\/([^/]+)(\/content)?$/u.exec(path);
  if (picture) return !params.size && image.test(picture[1]!) &&
    (method === 'GET' || writable && method === 'DELETE' && !picture[2]);
  const files = /^attachment-drafts\/([^/]+)\/attachments(?:\/([^/]+)(\/content)?)?$/u.exec(path);
  if (!writable || !files || !id.test(files[1]!)) return false;
  if (!files[2]) return method === 'GET' && !params.size;
  if (!uuid.test(files[2])) return false;
  if (files[3]) return method === 'GET' && !params.size;
  if (method === 'DELETE') return !params.size;
  const name = params.get('name');
  return method === 'PUT' && params.size === 1 && !!name?.trim() && name.length <= 200 && !/[\x00-\x1f\x7f]/u.test(name);
}

function business(method: string, path: string, params: URLSearchParams): boolean {
  const get = method === 'GET', post = method === 'POST';
  if (path === '/api/device-push') return (get || post) && !params.size;
  if (get && path === '/api/events') return only(params, 'after', 'windowId') && cursor.test(params.get('after') ?? '0') &&
    (!params.has('windowId') || id.test(params.get('windowId')!));
  if (get && path === '/api/sessions') return params.size === 1 && params.get('workspace') === 'all';
  if (get && path === '/api/tasks') return listQuery(params, true);
  if (get && path === '/api/inbox') return listQuery(params, false);
  if (get && path === '/api/daily') return dailyQuery(params);
  if (get && path === '/api/daily/task-links') {
    const ids = params.get('ids')?.split(',');
    return params.size === 1 && !!ids && ids.length <= 100 && ids.every(value => id.test(value));
  }
  if (path === '/api/inbox/pull') return post && !params.size;
  const item = /^\/api\/inbox\/([^/]+)(?:\/(state|decision|artifact))?$/u.exec(path);
  if (item && identifier(item[1]!, 512)) {
    if (item[2] === 'artifact') return get && (!params.size || params.size === 1 && id.test(params.get('child') ?? ''));
    return !params.size && (item[2] ? post : get);
  }
  const task = /^\/api\/tasks\/([^/]+)(?:\/(control|artifacts))?$/u.exec(path);
  if (task && id.test(task[1]!)) {
    if (task[2]) return !params.size && (task[2] === 'control' ? post : get);
    const before = params.get('before') ?? '1';
    return get && only(params, 'before') && positive.test(before) && Number.isSafeInteger(Number(before));
  }
  if (params.size) return false;
  if (get) return path === '/api/speech/status' || path === '/api/daily/projects' ||
    /^\/api\/daily\/images\/[a-f0-9]{64}$/u.test(path) || /^\/api\/artifacts\/[A-Za-z0-9._:-]{1,128}$/u.test(path);
  return post && ['/api/access/logout', '/api/speech/transcriptions', '/api/daily', '/api/daily/preview', '/api/daily/images', '/api/daily/convert'].includes(path);
}

export function deviceRouteStatus(method: string, url: URL, scope: DeviceScope): 200 | 401 | 403 | 404 {
  if (!scope.current()) return 401;
  const { pathname: path, searchParams: params } = url;
  if (url.hash || /%(?![a-f0-9]{2})/iu.test(url.search) || path.includes('//') || params.size !== new Set(params.keys()).size ||
    [...params].some(([key, value]) => !key || !value || value.includes('\ufffd'))) return 403;
  const match = /^\/api\/(?:assistant|sessions\/([^/]+))\/(.+)$/u.exec(path);
  if (!match) return business(method, path, params) ? 200 : 403;
  const raw = match[1], tail = match[2]!;
  const sessionId = raw ? identifier(raw) : GLOBAL_ASSISTANT_SESSION_ID;
  if (!sessionId) return 403;
  const file = tail === 'images' || tail.startsWith('images/') || tail.startsWith('attachment-drafts/');
  if (file && !raw || !file && raw && sessionId === GLOBAL_ASSISTANT_SESSION_ID) return 403;
  if (tail.startsWith('attachment-drafts/') && raw !== sessionId) return 403;
  const allowed = (kind: SessionScope['kind']) => file ? resource(method, tail, params, kind !== 'run') : conversation(method, tail, params, kind);
  const global = sessionId === GLOBAL_ASSISTANT_SESSION_ID;
  if (!allowed(global ? 'global' : 'work')) return 403;
  const target = scope.session(sessionId);
  if (!target || global !== (target.kind === 'global')) return 404;
  if (target.kind === 'global' || target.kind === 'work') return 200;
  return target.kind === 'run' && allowed('run') ? 200 : 403;
}

export function deviceRouteAllowed(method: string, url: URL, scope: DeviceScope): boolean {
  return deviceRouteStatus(method, url, scope) === 200;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 来源字段是直接请求的资源入口，引用的真实归属还需由业务服务核对。 */
export function remoteBodyAllowed(body: unknown, sessionId: string): boolean {
  if (!object(body) || 'assistantSessionId' in body && body.assistantSessionId !== sessionId) return false;
  if (body.view != null || body.currentView != null || body.agentId != null || body.streamingBehavior != null) return false;
  if (body.contextRefs !== undefined && (!Array.isArray(body.contextRefs) || body.contextRefs.length !== 0)) return false;
  const quote = body.quote;
  if (quote == null) return true;
  if (!object(quote) || quote.sourceKind !== undefined && quote.sourceKind !== 'message') return false;
  if ('sourceFile' in quote || 'sourceBook' in quote || 'sourceMessage' in quote || 'sourceNote' in quote || 'sourceMcp' in quote) return false;
  return quote.sourceSessionId === undefined || quote.sourceSessionId === sessionId;
}
