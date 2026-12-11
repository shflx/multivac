import { COORDINATOR_PROJECT_PATH } from '@multivac/contracts';
import type { IncomingMessage } from 'node:http';

const GLOBAL_SESSION = 'global-coordinator';
const remoteRequests = new WeakSet<IncomingMessage>();
export function markRemoteRequest(request: IncomingMessage): void { remoteRequests.add(request); }
export function isRemoteRequest(request: IncomingMessage): boolean { return remoteRequests.has(request); }

function validRequestId(encoded: string): boolean {
  try { return /^[A-Za-z0-9._:-]{1,512}$/u.test(decodeURIComponent(encoded)); } catch { return false; }
}

/**
 * 默认拒绝；匹配方法与完整路径，图片仅允许准确的全局会话 ID 或日常图片 ID。
 * Inbox 只开放请求自身事实、绑定成果与原业务决定，不开放来源会话、任务或任意成果读取。
 * 日常只开放事项读写、预览与图片，不开放打开工作区会话（/api/daily/session）或转成任务（/api/daily/convert）。
 */
export function remoteRouteAllowed(method: string, path: string): boolean {
  if (path === COORDINATOR_PROJECT_PATH) return method === 'GET' || method === 'PUT';
  if (method === 'GET' && path === '/api/speech/status' || method === 'POST' && path === '/api/speech/transcriptions') return true;
  if (method === 'GET' && ['/api/assistant/session', '/api/assistant/page-state', '/api/assistant/tools',
    '/api/assistant/model-selection', '/api/assistant/events', '/api/assistant/authorizations',
    '/api/assistant/proposals', '/api/assistant/confirmations', '/api/events', '/api/inbox', '/api/daily', '/api/daily/projects'].includes(path)) return true;
  if (method === 'POST' && ['/api/daily', '/api/daily/preview', '/api/daily/images'].includes(path)) return true;
  if (method === 'GET' && /^\/api\/daily\/images\/[a-f0-9]{64}$/u.test(path)) return true;
  const confirmation = /^\/api\/assistant\/confirmations\/([^/]+)(?:\/(decision|reconcile))?$/u.exec(path);
  if (confirmation) {
    if (!validRequestId(confirmation[1]!)) return false;
    return confirmation[2] ? method === 'POST' : method === 'GET';
  }
  const inbox = /^\/api\/inbox\/([^/]+)(?:\/(state|decision|reconcile|artifact))?$/u.exec(path);
  if (inbox) {
    if (!validRequestId(inbox[1]!)) return false;
    return !inbox[2] || inbox[2] === 'artifact' ? method === 'GET' : method === 'POST';
  }
  if (method === 'GET' && /^\/api\/assistant\/(?:commands|tools)\/[^/%]+$/u.test(path)) return true;
  if (method === 'PUT' && path === '/api/assistant/page-state') return true;
  if (method === 'POST' && ['/api/assistant/turns', '/api/assistant/turns/current/cancel'].includes(path)) return true;
  if (method === 'POST' && /^\/api\/assistant\/(?:authorizations|proposals)\/[^/%]+\/decision$/u.test(path)) return true;
  const files = /^\/api\/sessions\/global-coordinator\/attachment-drafts\/[A-Za-z0-9._:-]{1,128}\/attachments(?:\/([a-f0-9-]{36})(?:\/(content))?)?$/.exec(path);
  if (files) return method === 'GET' && (!files[1] || files[2] === 'content') || !!files[1] && !files[2] && ['PUT', 'DELETE'].includes(method);
  if (method === 'POST' && path === `/api/sessions/${GLOBAL_SESSION}/images`) return true;
  if (method === 'GET' && /^\/api\/sessions\/global-coordinator\/images\/[a-f0-9]{64}(?:\/content)?$/u.test(path)) return true;
  return method === 'DELETE' && /^\/api\/sessions\/global-coordinator\/images\/[a-f0-9]{64}$/u.test(path);
}

/** 来源字段是直接请求的资源入口，不允许借正文指定其他会话或读取文件/书籍。 */
export function remoteBodyAllowed(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const value = body as Record<string, unknown>;
  if ('assistantSessionId' in value && value.assistantSessionId !== GLOBAL_SESSION) return false;
  // view 是当前发送契约；兼容拒绝旧字段，不能让远程伪造本机终端上下文。
  if (value.view !== undefined && value.view !== null || value.currentView !== undefined && value.currentView !== null) return false;
  if (value.contextRefs !== undefined && (!Array.isArray(value.contextRefs) || value.contextRefs.length !== 0)) return false;
  const quote = value.quote;
  if (quote !== undefined && quote !== null) {
    if (typeof quote !== 'object') return false;
    const source = quote as Record<string, unknown>;
    if (source.sourceKind !== undefined && source.sourceKind !== 'message') return false;
    if ('sourceFile' in source || 'sourceBook' in source || 'sourceMessage' in source || 'sourceNote' in source) return false;
    if (source.sourceSessionId !== undefined && source.sourceSessionId !== GLOBAL_SESSION) return false;
  }
  return true;
}
