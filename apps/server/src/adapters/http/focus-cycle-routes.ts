import type { IncomingMessage, ServerResponse } from 'node:http';
import { FocusControlSchema, InboxPullSchema } from '@multivac/contracts';
import type { FocusCycleService } from '../../application/focus-cycle-service.js';
import { TaskServiceError } from '../../modules/tasks/task-error.js';
import { checkSchema } from '../../modules/validation.js';
import { readJsonBody, RequestBodyTooLargeError } from './json-body.js';
import { accessError, type RemoteAccess } from './remote-access.js';
import { assertDeviceAccess, DeviceBusinessError } from './device-business.js';
import { isRemoteRequest } from './remote-policy.js';
import { isMobileRequest } from './terminal-entry.js';
import { requestOrigin } from './window-origin.js';

function statisticsZone(params: URLSearchParams): string {
  const timeZone = params.get('timeZone');
  if (params.size === 1 && timeZone && timeZone.length <= 100) {
    try {
      new Intl.DateTimeFormat('en', { timeZone });
      return timeZone;
    } catch (error) { if (!(error instanceof RangeError)) throw error; }
  }
  throw new TaskServiceError('INVALID_REQUEST', '统计查询仅接受一个有效时区。');
}

export function createFocusCycleHandler(service: FocusCycleService, access: RemoteAccess) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const write = request.method === 'POST';
    const pull = write && url.pathname === '/api/inbox/pull';
    const statistics = url.pathname === '/api/focus-cycle/statistics';
    if (!pull && !statistics && (url.pathname !== '/api/focus-cycle' || (!write && request.method !== 'GET'))) return false;
    if (!pull && (isRemoteRequest(request) || isMobileRequest(request) || !access.allowsLocalEntry(request, write))) {
      accessError(response, 403, 'ACCESS_DENIED', '专注循环仅允许本机桌面访问。');
      return true;
    }
    const send = (value: unknown) => {
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify(value));
    };
    try {
      if (statistics) {
        if (request.method !== 'GET') accessError(response, 405, 'INVALID_REQUEST', '统计只提供读取接口。');
        else send(service.statistics(statisticsZone(url.searchParams)));
        return true;
      }
      if (url.searchParams.size) throw new TaskServiceError('INVALID_REQUEST', '不接受查询参数。');
      if (!write) {
        send({ cycle: service.current().cycle, serverNow: Date.now() });
        return true;
      }
      if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
        throw new TaskServiceError('INVALID_REQUEST', '请求必须使用 JSON。');
      }
      const body = await readJsonBody(request);
      const origin = requestOrigin(request);
      if (pull) {
        assertDeviceAccess(request, url);
        if (!checkSchema(InboxPullSchema, body)) throw new TaskServiceError('INVALID_REQUEST', '拉取参数无效。');
        send(service.execute({ action: 'pull', revision: body.revision }, origin));
      } else {
        if (!checkSchema(FocusControlSchema, body)) throw new TaskServiceError('INVALID_REQUEST', '循环操作无效。');
        send(service.execute(body, origin));
      }
    } catch (error) {
      if (error instanceof DeviceBusinessError) error.send(response);
      else if (error instanceof TaskServiceError) accessError(response, error.code === 'FOCUS_CONFLICT' ? 409 : 400, error.code, error.message);
      else if (error instanceof RequestBodyTooLargeError) accessError(response, 413, 'BODY_TOO_LARGE', '请求过大。');
      else if (!statistics && error instanceof SyntaxError) accessError(response, 400, 'INVALID_REQUEST', '请求格式无效。');
      else accessError(response, 500, 'INTERNAL_ERROR', '专注循环请求处理失败。');
    }
    return true;
  };
}
