import type { IncomingMessage, ServerResponse } from 'node:http';
import { AnalysisError, type AnalysisStore } from '../../modules/analysis/analysis-store.js';

export async function analysisInput(request: IncomingMessage, maxBytes = 800_000): Promise<Record<string, unknown>> {
  if (!/^application\/json(?:\s*;|$)/iu.test(request.headers['content-type'] ?? '')) throw new AnalysisError('分析本请求必须使用 JSON。', 415);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) throw new AnalysisError('请求超过大小限制。', 413);
    chunks.push(bytes);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AnalysisError('请求参数无效。');
  return value as Record<string, unknown>;
}

export function analysisResponse(response: ServerResponse, value: unknown, status = 200): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(value));
}

export type AnalysisSubroute = (request: IncomingMessage, response: ServerResponse, id: string, path: string, url: URL) => Promise<boolean>;

export function createAnalysisRequestHandler(store: AnalysisStore, subroutes: AnalysisSubroute[] = [], beforeRemove?: (id: string) => void) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const match = /^\/api\/analysis(?:\/([^/]+)(\/.*)?)?$/u.exec(url.pathname);
    if (!match) return false;
    try {
      const id = match[1];
      const method = request.method;
      if (match[2] && id) {
        store.require(id);
        for (const handle of subroutes) if (await handle(request, response, id, match[2], url)) return true;
        throw new AnalysisError('分析本操作不存在。', 404);
      }
      if (!id && method === 'GET') analysisResponse(response, store.list());
      else if (!id && method === 'POST') analysisResponse(response, store.create((await analysisInput(request)).name), 201);
      else if (id && method === 'GET') analysisResponse(response, store.get(id));
      else if (id && method === 'PUT') analysisResponse(response, store.rename(id, (await analysisInput(request)).name));
      else if (id && method === 'DELETE') {
        beforeRemove?.(id);
        store.remove(id);
        analysisResponse(response, { id });
      } else throw new AnalysisError('不支持的分析本操作。', 405);
    } catch (error) {
      const status = error instanceof AnalysisError ? error.status : error instanceof SyntaxError ? 400 : 500;
      const message = status === 500 ? '分析本读取或保存失败。' : (error as Error).message;
      analysisResponse(response, { error: { message } }, status);
    }
    return true;
  };
}
