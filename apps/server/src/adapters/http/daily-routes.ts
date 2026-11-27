import type { IncomingMessage, ServerResponse } from 'node:http';
import { Check } from 'typebox/value';
import { DailyCommandSchema, DailyConvertSchema, DailyPreviewInputSchema, type DailyView } from '@multivac/contracts';
import { DailyError, type DailyRepository } from '../../modules/daily/repository.js';
import { readJsonBody, RequestBodyTooLargeError } from './json-body.js';

import type { TaskService } from '../../application/task-service.js';
import { TaskServiceError } from '../../modules/tasks/task-error.js';
import { ProjectServiceError } from '../../application/project-service.js';
import type { DailyPreview } from '../../modules/daily/preview.js';

const views = new Set<string>(['today', 'later', 'done', 'done-today', 'bugs']);

export function createDailyRequestHandler(daily: DailyRepository, preview?: DailyPreview, tasks?: TaskService) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (!['/api/daily', '/api/daily/preview', '/api/daily/convert'].includes(url.pathname)) return false;
    const send = (status: number, data: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify(data));
    };
    try {
      if (url.pathname === '/api/daily/convert') {
        if (request.method !== 'POST') throw new DailyError('不支持的转换操作。', 405);
        if (!tasks) throw new DailyError('任务服务不可用。', 503);
        const input = await readJsonBody(request);
        if (!Check(DailyConvertSchema, input)) throw new DailyError('请选择项目并填写任务标题。');
        send(200, daily.convert(input, tasks));
      } else if (url.pathname === '/api/daily/preview') {
        if (request.method !== 'POST') throw new DailyError('不支持的预览操作。', 405);
        if (!preview) throw new DailyError('模型拆分不可用。', 503);
        const input = await readJsonBody(request);
        if (!Check(DailyPreviewInputSchema, input)) throw new DailyError('原文为空、超过 12000 字或参数无效。');
        const controller = new AbortController();
        const abort = () => controller.abort();
        response.once('close', abort);
        try { send(200, await preview.split(input, controller.signal)); }
        finally { response.off('close', abort); }
      } else if (request.method === 'GET') {
        const view = url.searchParams.get('view') ?? 'today';
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const limit = Number(url.searchParams.get('limit') ?? 50);
        if (!views.has(view) || !Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
          throw new DailyError('列表参数无效。');
        }
        send(200, daily.list(view as DailyView, url.searchParams.get('zone') ?? 'UTC', offset, limit));
      } else if (request.method === 'POST') {
        const input = await readJsonBody(request, 2 * 1024 * 1024);
        if (!Check(DailyCommandSchema, input)) throw new DailyError('事项参数无效。');
        send(200, daily.command(input));
      } else throw new DailyError('不支持的事项操作。', 405);
    } catch (error) {
      if (error instanceof DailyError) send(error.status, { error: { message: error.message, current: error.current } });
      else if (error instanceof TaskServiceError) send(error.code === 'TASK_CONFLICT' ? 409 : 400, { error: { message: error.message } });
      else if (error instanceof ProjectServiceError) send(400, { error: { message: error.message } });
      else if (error instanceof RequestBodyTooLargeError) send(413, { error: { message: '事项内容过长。' } });
      else if (error instanceof SyntaxError) send(400, { error: { message: '请求格式无效。' } });
      else throw error;
    }
    return true;
  };
}
