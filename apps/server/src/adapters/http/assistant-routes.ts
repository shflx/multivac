import { sendList } from './text-response.js';
import { NotesError } from '../../modules/notes/note.js';
import type { SessionContextManagementService } from '../../application/session-context-management-service.js';
import type { CoordinatorProjectService } from '../../application/coordinator-project-service.js';
import { CompactSessionContextSchema, COORDINATOR_PROJECT_PATH, SetCoordinatorProjectSchema } from '@multivac/contracts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { assertDeviceAccess, DeviceBusinessError } from './device-business.js';
import { deviceRouteStatus, deviceScope, remoteBodyAllowed, type DeviceScope } from './remote-policy.js';
import { deviceEvent, devicePage, deviceReceipt, deviceState, deviceToolDetail, deviceTools } from './device-projection.js';
import { validateAssistantQuote } from '../../modules/sessions/assistant-quote.js';
import {
  ASSISTANT_DRAFT_MAX_UTF8_BYTES,
  ASSISTANT_EVENT_REPLAY_MAX_LIMIT,
  ASSISTANT_SESSION_MAX_LIMIT,
  type AssistantQuote,
  type AssistantSessionPageResponse,
  ASSISTANT_QUOTE_MAX_UTF8_BYTES,
  ASSISTANT_PAGE_STATE_BODY_LIMIT_BYTES,
  ASSISTANT_TURN_BODY_LIMIT_BYTES,
  AssistantCommandReconciliationResponseSchema,
  AssistantPageStatePutSchema,
  AssistantSessionQuerySchema,
  AssistantToolExecutionQuerySchema,
  CancelAssistantTurnCommandSchema,
  SendAssistantMessageCommandSchema,
  type AssistantApiErrorCode,
  type AssistantApiErrorResponse,
  type AssistantEventRangeResponse,
  type AssistantSessionQuery,
  type AssistantToolExecutionQuery,
  SetSessionModelSchema, SetSessionThinkingLevelSchema,
  GLOBAL_ASSISTANT_SESSION_ID,
} from '@multivac/contracts';
import type { SessionModelSelectionService } from '../../application/session-model-selection-service.js';
import { checkSchema as Check } from '../../modules/validation.js';
import {
  AssistantSessionService,
  AssistantSessionServiceError,
} from '../../application/assistant-session-service.js';
import {
  AssistantTurnCommandService,
  AssistantTurnCommandServiceError,
} from '../../application/assistant-turn-command-service.js';
import { WorkspaceSessionServiceError } from '../../application/workspace-session-service.js';
import { accessError, type RemoteAccess } from './remote-access.js';
import { terminalEntryDenial } from './terminal-entry.js';
import { requestWindowId } from './window-origin.js';
import {
  AssistantEventCursorExpiredError,
  type AssistantEventRepository,
} from '../../modules/sessions/assistant-turn.js';
import { readJsonBody, RequestBodyTooLargeError } from './json-body.js';

const desktopDraft = '此版本草稿含手机不支持的引用，请先在电脑上处理，再重新读取。';

/** 页面状态仓库只负责版本，不验证来源；旧草稿也必须在当前可读历史找到锚点。 */
async function readableQuote(scope: DeviceScope, sessionId: string, service: AssistantSessionService, quote?: AssistantQuote | null): Promise<boolean> {
  if (!quote) return true;
  if (quote.sourceKind === 'book' || !remoteBodyAllowed({ quote }, sessionId)) return false;
  let before: string | null = null;
  do {
    if (!scope.current() || !scope.session(sessionId)) return false;
    const page: AssistantSessionPageResponse = await service.getSessionPage({
      limit: ASSISTANT_SESSION_MAX_LIMIT, ...(before ? { before } : {}),
    });
    if (page.assistantSessionId !== sessionId || page.runtimeSessionId !== quote.sourceRuntimeSessionId) return false;
    if (!validateAssistantQuote(quote, devicePage(page))) return true;
    if (!page.hasMore || page.nextBefore === before) return false;
    before = page.nextBefore;
  } while (before);
  return false;
}

/** 引用超限不静默截断；在契约校验前单独判定，返回可被前端区分的 413。 */
function quoteTextTooLarge(body: unknown): boolean {
  if (typeof body !== 'object' || body === null || !('quote' in body)) return false;
  const quote = (body as { quote: unknown }).quote;
  if (typeof quote !== 'object' || quote === null || !('text' in quote)) return false;
  const text = (quote as { text: unknown }).text;
  return typeof text === 'string' &&
    Buffer.byteLength(text, 'utf8') > ASSISTANT_QUOTE_MAX_UTF8_BYTES;
}

function writable(response: ServerResponse): boolean {
  return !response.destroyed && !response.writableEnded;
}

function writeJson(response: ServerResponse, status: number, value: unknown): void {
  if (!writable(response)) return;
  const body = Buffer.from(JSON.stringify(value));
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
  });
  response.end(body);
}

function writeError(
  response: ServerResponse,
  status: number,
  code: AssistantApiErrorCode,
  message: string,
): void {
  const body: AssistantApiErrorResponse = { error: { code, message } };
  writeJson(response, status, body);
}

function serviceErrorStatus(code: AssistantApiErrorCode): number {
  switch (code) {
    case 'INVALID_CURSOR':
    case 'INVALID_REQUEST':
      return 400;
    case 'PAGE_STATE_CONFLICT':
    case 'COMMAND_ID_CONFLICT':
    case 'EVENT_CURSOR_EXPIRED':
      return 409;
    case 'COMMAND_STATE_MISMATCH':
      return 422;
    case 'ASSISTANT_SESSION_BINDING_MISMATCH':
    case 'ASSISTANT_SESSION_RECOVERY_FAILED':
    case 'ASSISTANT_SESSION_UNAVAILABLE':
    case 'DEFAULT_MODEL_UNAVAILABLE':
      return 503;
    case 'NOT_FOUND':
      return 404;
    default:
      return 500;
  }
}

function parseSessionQuery(url: URL): AssistantSessionQuery | undefined {
  const allowed = new Set(['before', 'limit']);
  if ([...url.searchParams.keys()].some((key) => !allowed.has(key))) return undefined;
  const before = url.searchParams.get('before');
  const limitValue = url.searchParams.get('limit');
  if (url.searchParams.getAll('before').length > 1 || url.searchParams.getAll('limit').length > 1) {
    return undefined;
  }
  if (before !== null && before.length === 0) return undefined;
  if (limitValue !== null && !/^\d+$/u.test(limitValue)) return undefined;
  const query = {
    ...(before === null ? {} : { before }),
    ...(limitValue === null ? {} : { limit: Number(limitValue) }),
  };
  return Check(AssistantSessionQuerySchema, query) ? query : undefined;
}

function parseToolExecutionQuery(url: URL): AssistantToolExecutionQuery | undefined {
  const allowed = new Set(['before', 'limit']);
  if ([...url.searchParams.keys()].some((key) => !allowed.has(key))) return undefined;
  const before = url.searchParams.get('before');
  const limitValue = url.searchParams.get('limit');
  if (url.searchParams.getAll('before').length > 1 || url.searchParams.getAll('limit').length > 1) {
    return undefined;
  }
  if (before !== null && !/^(0|[1-9][0-9]*)$/u.test(before)) return undefined;
  if (limitValue !== null && !/^\d+$/u.test(limitValue)) return undefined;
  const query = {
    ...(before === null ? {} : { before }),
    ...(limitValue === null ? {} : { limit: Number(limitValue) }),
  };
  return Check(AssistantToolExecutionQuerySchema, query) ? query : undefined;
}

interface EventRangeQuery {
  after: string;
  until: string;
  limit: number;
}

/**
 * 补漏读取的参数：after 与 until 必填且 until 不小于 after，limit 可选（1 到回放上限）；不接受其他参数与重复参数。
 * 这条路径不再提供事件流：不带 until 的请求（包括原来按会话订阅事件流的请求）同样按参数无效返回 400。
 */
function parseEventRangeQuery(url: URL): EventRangeQuery | null {
  const allowed = new Set(['after', 'until', 'limit']);
  const keys = [...url.searchParams.keys()];
  if (keys.some((key) => !allowed.has(key)) || new Set(keys).size !== keys.length) return null;
  const after = url.searchParams.get('after');
  const until = url.searchParams.get('until');
  const limitValue = url.searchParams.get('limit');
  const cursorPattern = /^(0|[1-9][0-9]*)$/u;
  if (after === null || until === null || !cursorPattern.test(after) || !cursorPattern.test(until)) return null;
  if (Number(until) < Number(after)) return null;
  if (limitValue !== null && !/^[1-9][0-9]*$/u.test(limitValue)) return null;
  const limit = limitValue === null ? ASSISTANT_EVENT_REPLAY_MAX_LIMIT : Number(limitValue);
  if (limit > ASSISTANT_EVENT_REPLAY_MAX_LIMIT) return null;
  return { after, until, limit };
}

/**
 * 按会话读取 (after, until] 之间的公共事件：复用 listAfter（按会话过滤、按 cursor 升序），多取一条判断是否还有下一页。
 * 游标过期时抛出 AssistantEventCursorExpiredError（409）。
 */
function readEventRange(
  repository: AssistantEventRepository,
  assistantSessionId: string,
  query: EventRangeQuery,
  scope?: DeviceScope,
): AssistantEventRangeResponse {
  const until = Number(query.until);
  const events: AssistantEventRangeResponse['events'] = [];
  let after = query.after;
  // 契约用最后一条可见事件续页；跳过全被过滤的原始页，绝不返回空页 + hasMore。
  const size = scope ? ASSISTANT_EVENT_REPLAY_MAX_LIMIT : query.limit + 1;
  do {
    const page = repository.listAfter(after, size, assistantSessionId);
    for (const raw of page) {
      if (Number(raw.cursor) > until) return { events, hasMore: false };
      after = raw.cursor;
      if (raw.assistantSessionId !== assistantSessionId) continue;
      const event = scope ? deviceEvent(scope, raw) : raw;
      if (!event) continue;
      if (events.length === query.limit) return { events, hasMore: true };
      events.push(event);
    }
    if (page.length < size) break;
  } while (Number(after) < until);
  return { events, hasMore: false };
}


/**
 * 会话级接口的两种前缀：`/api/assistant/*` 是全局协调会话（保留原有路径），
 * `/api/sessions/:id/*` 是任意会话；返回会话 id 与去掉前缀后的子路径。
 */
function sessionRoute(pathname: string): { sessionId: string; path: string } | null {
  if (pathname.startsWith('/api/assistant/')) {
    return { sessionId: GLOBAL_ASSISTANT_SESSION_ID, path: pathname.slice('/api/assistant'.length) };
  }
  const match = /^\/api\/sessions\/([^/]+)(\/.+)$/u.exec(pathname);
  if (!match?.[1] || !match[2]) return null;
  try {
    return { sessionId: decodeURIComponent(match[1]), path: match[2] };
  } catch {
    return null;
  }
}

function commandPathId(pathname: string): string | null {
  const match = /^\/commands\/([^/]+)$/u.exec(pathname);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

function toolExecutionPathId(pathname: string): string | null {
  const match = /^\/tools\/([^/]+)$/u.exec(pathname);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

/** 单个会话的应用服务：页面与历史、命令、选模。 */
export interface AssistantSessionHandlers {
  service: AssistantSessionService;
  commandService: AssistantTurnCommandService;
  contextService?: SessionContextManagementService | undefined;
  selectionService?: SessionModelSelectionService | undefined;
}

export interface AssistantRoutesOptions {
  /** 仅终端能力采用完整本机入口校验，普通聊天继续沿用原准入。 */
  remoteAccess?: RemoteAccess;
  coordinatorProject?: CoordinatorProjectService | undefined;
  /** 全局协调会话的服务；未提供 resolveSession 时只开放全局会话。 */
  service: AssistantSessionService;
  commandService: AssistantTurnCommandService;
  /** 补漏读取按会话读取事件仓库；事件推送由全局事件流负责（`event-stream-routes.ts`）。 */
  eventRepository: AssistantEventRepository;
  contextService?: SessionContextManagementService | undefined;
  selectionService?: SessionModelSelectionService;
  /** 仅为允许查看的项目归档会话提供只读历史服务。 */
  archivedSession?: ((sessionId: string) => AssistantSessionService | undefined) | undefined;
  /** 按会话 id 取得会话服务；会话不存在或已归档时抛出 NOT_FOUND。 */
  resolveSession?: ((sessionId: string) => AssistantSessionHandlers) | undefined;
  pageStateBodyLimitBytes?: number;
  turnBodyLimitBytes?: number;
}

export function createAssistantRequestHandler(options: AssistantRoutesOptions) {
  const pageStateBodyLimitBytes = options.pageStateBodyLimitBytes ?? ASSISTANT_PAGE_STATE_BODY_LIMIT_BYTES;
  const turnBodyLimitBytes = options.turnBodyLimitBytes ?? ASSISTANT_TURN_BODY_LIMIT_BYTES;

  const resolveSession = (sessionId: string): AssistantSessionHandlers => {
    if (options.resolveSession) return options.resolveSession(sessionId);
    if (sessionId !== GLOBAL_ASSISTANT_SESSION_ID) {
      throw new AssistantSessionServiceError('NOT_FOUND', '会话不存在或已归档。');
    }
    return options;
  };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const scope = deviceScope(request);
    const url = new URL(request.url ?? '/', 'http://localhost');
    const authorized = () => {
      if (!scope) return true;
      const status = deviceRouteStatus(request.method ?? '', url, scope);
      if (status === 200) return true;
      if (status === 401) accessError(response, status, 'LOGIN_REQUIRED', '设备登录已失效。');
      else if (status === 404) writeError(response, status, 'NOT_FOUND', '会话不存在。');
      else writeError(response, status, 'INVALID_REQUEST', '设备不支持此操作。');
      return false;
    };
    const respond = (status: number, result: unknown) => {
      if (authorized()) writeJson(response, status, result);
    };
    try {
      if (!authorized()) return;
      if (url.pathname === COORDINATOR_PROJECT_PATH && options.coordinatorProject) {
        if (request.method === 'GET') return writeJson(response, 200, options.coordinatorProject.get());
        if (request.method !== 'PUT') return writeError(response, 404, 'NOT_FOUND', '接口不存在。');
        if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
          return writeError(response, 415, 'INVALID_REQUEST', '关联项目命令必须使用 application/json。');
        }
        const body = await readJsonBody(request, pageStateBodyLimitBytes);
        if (!Check(SetCoordinatorProjectSchema, body)) return writeError(response, 400, 'INVALID_REQUEST', '关联项目命令无效。');
        if (!authorized()) return;
        return respond(200, await options.coordinatorProject.set(body));
      }
      const route = sessionRoute(url.pathname);
      if (!route) return writeError(response, 404, 'NOT_FOUND', '接口不存在。');
      const { path } = route;
      if (request.method === 'GET' && path === '/session') {
        const query = parseSessionQuery(url);
        if (!query) return writeError(response, 400, 'INVALID_REQUEST', '会话分页参数无效。');
        const reader = (!scope ? options.archivedSession?.(route.sessionId) : undefined) ?? resolveSession(route.sessionId).service;
        const page = await reader.getSessionPage(query);
        if (!scope) return sendList(request, response, page);
        if (page.assistantSessionId !== route.sessionId) return writeError(response, 404, 'NOT_FOUND', '会话不存在。');
        return respond(200, devicePage(page));
      }

      const session = resolveSession(route.sessionId);
      const selectionService = session.selectionService;
      if (path === '/context' || path.startsWith('/context/')) {
        const context = session.contextService;
        if (!context) return writeError(response, 404, 'NOT_FOUND', '此宿主没有上下文管理入口。');
        if (request.method === 'GET' && path === '/context') return writeJson(response, 200, context.get());
        const match = /^\/context\/operations\/([A-Za-z0-9._:-]{1,128})$/u.exec(path);
        if (request.method === 'GET' && match) {
          const operation = context.getOperation(match[1]!);
          return operation ? writeJson(response, 200, operation) : writeError(response, 404, 'NOT_FOUND', '原压缩操作尚无记录。');
        }
        if (request.method === 'POST' && path === '/context/compact') {
          if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) return writeError(response, 415, 'INVALID_REQUEST', '压缩命令必须使用 application/json。');
          const body = await readJsonBody(request, pageStateBodyLimitBytes);
          if (!Check(CompactSessionContextSchema, body)) return writeError(response, 400, 'INVALID_REQUEST', '压缩命令无效。');
          const result = await context.compact(body);
          return writeJson(response, result.status === 'running' ? 202 : 200, result);
        }
        return writeError(response, 404, 'NOT_FOUND', '上下文管理接口不存在。');
      }

      if (selectionService && path.startsWith('/model-selection')) {
        if (request.method === 'GET' && path === '/model-selection') {
          return respond(200, await selectionService.getOptions());
        }
        const commandMatch = /^\/model-selection\/commands\/([A-Za-z0-9._:-]{1,128})$/u.exec(path);
        if (request.method === 'GET' && commandMatch) return respond(200, await selectionService.getCommand(commandMatch[1]!));
        if (request.method === 'POST' && ['/model-selection/model', '/model-selection/thinking'].includes(path)) {
          if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
            return writeError(response, 415, 'INVALID_REQUEST', '模型选择命令必须使用 application/json。');
          }
          const body = await readJsonBody(request, pageStateBodyLimitBytes);
          const isModel = path.endsWith('/model');
          if (isModel ? !Check(SetSessionModelSchema, body) : !Check(SetSessionThinkingLevelSchema, body)) {
            return writeError(response, 400, 'INVALID_REQUEST', '模型选择命令无效。');
          }
          if (!authorized()) return;
          const result = isModel
            ? await selectionService.setModel(body as import('@multivac/contracts').SetSessionModel)
            : await selectionService.setThinkingLevel(body as import('@multivac/contracts').SetSessionThinkingLevel);
          return respond(result.status === 'succeeded' ? 200 : result.status === 'unknown' ? 503 : 409, result);
        }
      }
      if (request.method === 'GET' && path === '/tools') {
        const query = parseToolExecutionQuery(url);
        if (!query) return writeError(response, 400, 'INVALID_REQUEST', '工具执行分页参数无效。');
        const page = await session.service.listToolExecutions(query);
        if (scope && page.assistantSessionId !== route.sessionId) return writeError(response, 404, 'NOT_FOUND', '会话不存在。');
        return respond(200, scope ? deviceTools(page) : page);
      }

      if (request.method === 'GET') {
        const toolCallId = toolExecutionPathId(path);
        if (toolCallId) {
          const tool = await session.service.getToolExecution(toolCallId);
          const detail = scope ? deviceToolDetail(tool) : tool;
          if (!detail || detail.toolCallId !== toolCallId) return writeError(response, 404, 'NOT_FOUND', '未找到该工具执行记录。');
          return respond(200, detail);
        }
      }

      if (request.method === 'GET' && path === '/page-state') {
        const state = await session.service.getPageState();
        if (!scope) return writeJson(response, 200, state);
        const projected = deviceState(route.sessionId, state);
        if (!projected || !await readableQuote(scope, route.sessionId, session.service, state.quote))
          return writeError(response, 409, 'PAGE_STATE_CONFLICT', desktopDraft);
        return respond(200, projected);
      }

      if (request.method === 'PUT' && path === '/page-state') {
        if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
          return writeError(response, 415, 'INVALID_REQUEST', '页面状态请求必须使用 application/json。');
        }
        const body = await readJsonBody(request, pageStateBodyLimitBytes);
        if (!authorized()) return;
        if (
          typeof body === 'object' && body !== null && 'draft' in body &&
          typeof body.draft === 'string' &&
          Buffer.byteLength(body.draft, 'utf8') > ASSISTANT_DRAFT_MAX_UTF8_BYTES
        ) {
          return writeError(response, 413, 'BODY_TOO_LARGE', '草稿超过可保存的大小限制。');
        }
        if (quoteTextTooLarge(body)) {
          return writeError(response, 413, 'BODY_TOO_LARGE', '引用内容超过可保存的大小限制。');
        }
        if (!Check(AssistantPageStatePutSchema, body)) {
          return writeError(response, 400, 'INVALID_REQUEST', '页面状态请求体无效。');
        }
        if (!scope) return writeJson(response, 200, await session.service.putPageState(body));
        const { agentId, ...input } = body;
        if (!remoteBodyAllowed(input, route.sessionId) || body.dailyItems)
          return writeError(response, 403, 'INVALID_REQUEST', '设备只能引用当前会话的消息。');
        const current = await session.service.getPageState();
        if (body.revision !== current.revision) return writeError(response, 409, 'PAGE_STATE_CONFLICT', '草稿已更新，请重新读取。');
        if (!deviceState(route.sessionId, current) || !await readableQuote(scope, route.sessionId, session.service, current.quote))
          return writeError(response, 409, 'PAGE_STATE_CONFLICT', desktopDraft);
        if ((agentId !== undefined && agentId !== (current.agentId ?? null)) ||
            !await readableQuote(scope, route.sessionId, session.service, body.quote))
          return writeError(response, 403, 'INVALID_REQUEST', '不能更换智能体或引用不可读的消息。');
        if (!authorized()) return;
        const saved = await session.service.putPageState({ ...body, agentId: current.agentId ?? null });
        const projected = deviceState(route.sessionId, saved);
        if (!projected) return writeError(response, 409, 'PAGE_STATE_CONFLICT', desktopDraft);
        return respond(200, projected);
      }

      if (request.method === 'POST' && path === '/turns') {
        if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
          return writeError(response, 415, 'INVALID_REQUEST', '消息命令必须使用 application/json。');
        }
        const body = await readJsonBody(request, turnBodyLimitBytes);
        if (!authorized()) return;
        if (
          typeof body === 'object' && body !== null && 'text' in body &&
          typeof body.text === 'string' &&
          Buffer.byteLength(body.text, 'utf8') > ASSISTANT_DRAFT_MAX_UTF8_BYTES
        ) {
          return writeError(response, 413, 'BODY_TOO_LARGE', '消息正文超过 12 KiB UTF-8 上限。');
        }
        if (quoteTextTooLarge(body)) {
          return writeError(
            response,
            413,
            'BODY_TOO_LARGE',
            `引用内容超过 ${ASSISTANT_QUOTE_MAX_UTF8_BYTES / 1024} KiB UTF-8 上限。`,
          );
        }
        if (!Check(SendAssistantMessageCommandSchema, body)) {
          return writeError(response, 400, 'INVALID_REQUEST', '消息命令请求体无效。');
        }
        if (scope) {
          const { agentId, ...input } = body;
          if (!remoteBodyAllowed(input, route.sessionId) || !await readableQuote(scope, route.sessionId, session.service, body.quote))
            return writeError(response, 403, 'INVALID_REQUEST', '设备只能向当前会话发送消息并引用可读正文。');
          if (agentId !== undefined && agentId !== (await session.service.getPageState()).agentId)
            return writeError(response, 403, 'INVALID_REQUEST', '设备不能更换当前智能体。');
          if (!authorized()) return;
        }
        const receipt = await session.commandService.send(body, {
          directUser: true,
          ...(scope && { assertCurrent: () => assertDeviceAccess(request, url) }),
          windowId: scope ? null : requestWindowId(request),
          localPrompt: !scope,
          terminalAccessAllowed: !scope && options.remoteAccess !== undefined && terminalEntryDenial(request, options.remoteAccess) === null,
        });
        if (!authorized()) return;
        if (receipt.terminalOutcome === 'rejected') {
          return writeError(
            response,
            422,
            receipt.error?.code === 'COMMAND_STATE_MISMATCH' ? 'COMMAND_STATE_MISMATCH' : 'INVALID_REQUEST',
            scope ? '消息命令被拒绝。' : receipt.error?.message ?? '消息命令被拒绝。',
          );
        }
        return writeJson(response, receipt.status === 'terminal' ? 200 : 202, scope ? deviceReceipt(receipt) : receipt);
      }

      if (request.method === 'POST' && path === '/turns/current/cancel') {
        if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
          return writeError(response, 415, 'INVALID_REQUEST', '取消命令必须使用 application/json。');
        }
        const body = await readJsonBody(request, pageStateBodyLimitBytes);
        if (!authorized()) return;
        if (scope && !remoteBodyAllowed(body, route.sessionId)) {
          return writeError(response, 403, 'INVALID_REQUEST', '设备只能停止当前会话。');
        }
        if (!Check(CancelAssistantTurnCommandSchema, body)) {
          return writeError(response, 400, 'INVALID_REQUEST', '取消命令请求体无效。');
        }
        const receipt = await session.commandService.cancel(body);
        if (!authorized()) return;
        if (receipt.terminalOutcome === 'rejected') {
          return writeError(response, 422, 'COMMAND_STATE_MISMATCH', scope ? '取消命令被拒绝。' : receipt.error?.message ?? '取消命令被拒绝。');
        }
        return writeJson(response, receipt.status === 'terminal' ? 200 : 202, scope ? deviceReceipt(receipt) : receipt);
      }

      const commandId = request.method === 'GET' ? commandPathId(path) : null;
      if (commandId) {
        const result = session.commandService.get(commandId);
        if (!Check(AssistantCommandReconciliationResponseSchema, result)) {
          throw new Error('命令对账响应不符合契约。');
        }
        if (scope && result.receipt) {
          if (result.receipt.assistantSessionId !== route.sessionId || result.receipt.commandId !== commandId)
            return writeError(response, 404, 'NOT_FOUND', '命令不存在。');
          return respond(200, { commandId, status: result.status, receipt: deviceReceipt(result.receipt) });
        }
        return respond(200, result);
      }

      // 按会话的补漏读取（只读，返回 JSON）；事件推送只经全局事件流 `GET /api/events`。
      if (request.method === 'GET' && path === '/events') {
        const query = parseEventRangeQuery(url);
        if (!query) {
          return writeError(response, 400, 'INVALID_REQUEST', '事件区间参数无效：after 与 until 必填；事件推送请连接全局事件流 /api/events。');
        }
        return respond(200, readEventRange(options.eventRepository, route.sessionId, query, scope));
      }

      writeError(response, 404, 'NOT_FOUND', '接口不存在。');
    } catch (error) {
      if (!writable(response) || !authorized()) return;
      if (error instanceof DeviceBusinessError) return error.send(response);
      if (scope && (error instanceof AssistantTurnCommandServiceError || error instanceof AssistantSessionServiceError || error instanceof WorkspaceSessionServiceError)) {
        return writeError(response, serviceErrorStatus(error.code), error.code,
          error.code === 'PAGE_STATE_CONFLICT' ? '草稿已更新，请重新读取。' : '会话操作未完成，请在电脑上核对详情。');
      }
      if (error instanceof NotesError) return writeError(response, error.status, 'INVALID_REQUEST', scope ? '会话操作未完成。' : error.message);
      if (error instanceof RequestBodyTooLargeError) {
        return writeError(response, 413, 'BODY_TOO_LARGE', '请求体超过大小限制。');
      }
      if (error instanceof SyntaxError) {
        return writeError(response, 400, 'INVALID_REQUEST', '请求体不是有效 JSON。');
      }
      if (error instanceof AssistantEventCursorExpiredError) {
        return writeError(response, 409, 'EVENT_CURSOR_EXPIRED', error.message);
      }
      if (error instanceof AssistantTurnCommandServiceError) {
        return writeError(response, serviceErrorStatus(error.code), error.code, error.message);
      }
      if (error instanceof AssistantSessionServiceError || error instanceof WorkspaceSessionServiceError) {
        return writeError(response, serviceErrorStatus(error.code), error.code, error.message);
      }
      writeError(response, 500, 'INTERNAL_ERROR', '服务处理请求时发生内部错误。');
    }
  };

  return { handle };
}
