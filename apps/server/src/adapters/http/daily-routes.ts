import type { IncomingMessage, ServerResponse } from 'node:http';
import { Check } from 'typebox/value';
import { DailyCommandSchema, type DailyView } from '@multivac/contracts';
import { DailyError, type DailyRepository } from '../../modules/daily/repository.js';
import { readJsonBody, RequestBodyTooLargeError } from './json-body.js';

const views = new Set<string>(['today', 'later', 'done', 'done-today', 'bugs']);

export function createDailyRequestHandler(daily: DailyRepository) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname !== '/api/daily') return false;
    const send = (status: number, data: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify(data));
    };
    try {
      if (request.method === 'GET') {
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
      else if (error instanceof RequestBodyTooLargeError) send(413, { error: { message: '事项内容过长。' } });
      else if (error instanceof SyntaxError) send(400, { error: { message: '请求格式无效。' } });
      else throw error;
    }
    return true;
  };
}
