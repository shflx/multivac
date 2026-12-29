import { sendList } from './text-response.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { checkSchema as Check } from '../../modules/validation.js';
import { InboxDecisionSchema, UpdateInboxStateSchema, InboxQuerySchema, InboxViewQuerySchema } from '@multivac/contracts';
import type { FocusCycleService } from '../../application/focus-cycle-service.js';
import type { InboxService } from '../../application/inbox-service.js';
import type { ArtifactService } from '../../application/artifact-service.js';
import { TaskServiceError } from '../../modules/tasks/task-error.js';
import { ToolAuthorizationServiceError } from '../../application/tool-authorization-service.js';
import { readJsonBody, RequestBodyTooLargeError } from './json-body.js';
import { requestOrigin } from './window-origin.js';
import { McpError } from '../../modules/mcp/mcp.js';
import { isRemoteRequest } from './remote-policy.js';

/** 远程入口不产生长期授权：记住会话或项目的目录授权只能回本机处理。 */
const LOCAL_ONLY_DECISIONS = new Set(['session', 'project', 'always-tool', 'always-service']);

export function createInboxHandler(service: InboxService, artifacts?: ArtifactService, focus?: Pick<FocusCycleService, 'current'>) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const match = /^\/api\/inbox(?:\/([^/]+)(?:\/(state|decision|artifact))?)?$/.exec(url.pathname);
    if (!match) return false;
    const json = (status: number, value: unknown) => { response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); response.end(JSON.stringify(value)); };
    try {
      const id = match[1] ? decodeURIComponent(match[1]) : null;
      if (!id && request.method === 'GET') {
        const query: Record<string, unknown> = {};
        for (const [key, value] of url.searchParams) {
          if (key in query) throw new TaskServiceError('INVALID_REQUEST', '不接受重复筛选参数。');
          query[key] = ['offset', 'limit'].includes(key) ? Number(value) : value;
        }
        if (focus && Check(InboxViewQuerySchema, query)) await sendList(request, response, service.viewPage(query, focus.current()));
        else if (Check(InboxQuerySchema, query)) json(200, service.page(query));
        else throw new TaskServiceError('INVALID_REQUEST', 'Inbox 查询无效。');
      } else if (url.searchParams.size && !(id && match[2] === 'artifact' && request.method === 'GET')) throw new TaskServiceError('INVALID_REQUEST', '详情接口不接受查询参数。');
      else if (id && !match[2] && request.method === 'GET') json(200, { item: service.get(id) });
      else if (id && match[2] === 'artifact' && request.method === 'GET') {
        // 只读取请求绑定的整体或子任务版本，入口不接受任意 versionId。
        const child = url.searchParams.get('child');
        if (url.searchParams.size && (url.searchParams.size !== 1 || !child)) throw new TaskServiceError('INVALID_REQUEST', '只接受单个子任务标识。');
        const item = service.get(id);
        const member = child ? item.human?.reviewItems?.find(entry => entry.taskId === child) : null;
        const versionId = child ? (member?.kind === 'artifact' ? member.versionId : null) : item.artifactVersionId;
        if (!versionId || !artifacts) throw new TaskServiceError('NOT_FOUND', '此请求没有绑定成果。');
        json(200, await artifacts.read(versionId));
      }
      else if (id && match[2] && match[2] !== 'artifact' && request.method === 'POST') {
        if (!request.headers['content-type']?.startsWith('application/json')) throw new TaskServiceError('INVALID_REQUEST', '请求必须使用 JSON。');
        const input = await readJsonBody(request);
        if (match[2] === 'state') {
          if (!Check(UpdateInboxStateSchema, input)) throw new TaskServiceError('INVALID_REQUEST', '草稿参数无效。');
          json(200, { state: service.updateState(id, input, requestOrigin(request)) });
        }
        else {
          if (!Check(InboxDecisionSchema, input)) throw new TaskServiceError('INVALID_REQUEST', '决定参数无效。');
          if (isRemoteRequest(request) && LOCAL_ONLY_DECISIONS.has(input.decision)) throw new TaskServiceError('INVALID_REQUEST', '远程入口只能授权本次操作；记住授权请在本机处理。');
          json(200, { item: await service.decide(id, input, requestOrigin(request)) });
        }
      } else throw new TaskServiceError('NOT_FOUND', '接口不存在。');
    } catch (error) {
      if (error instanceof McpError) { json(error.status, { error: { code: error.code, message: error.message } }); return true; }
      const known = error instanceof TaskServiceError || error instanceof ToolAuthorizationServiceError;
      const code = known ? error.code : error instanceof RequestBodyTooLargeError ? 'BODY_TOO_LARGE' : error instanceof SyntaxError ? 'INVALID_REQUEST' : 'INTERNAL_ERROR';
      json(code === 'NOT_FOUND' ? 404 : code === 'BODY_TOO_LARGE' ? 413 : code === 'INVALID_REQUEST' ? 400 : code === 'INTERNAL_ERROR' ? 500 : 409, { error: { code, message: known ? error.message : 'Inbox 请求处理失败。' } });
    }
    return true;
  };
}
