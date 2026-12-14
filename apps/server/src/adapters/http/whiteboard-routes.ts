import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  WHITEBOARD_LIMITS as limits, WhiteboardCommandIdSchema, WhiteboardImageIdSchema, WhiteboardScopeSchema,
} from '@multivac/contracts';
import type { WhiteboardService } from '../../application/whiteboard-service.js';
import { checkSchema } from '../../modules/validation.js';
import { readWrite, WhiteboardError } from '../../modules/whiteboard/whiteboard.js';

function invalid(): never {
  throw new WhiteboardError(400, 'INVALID_REQUEST', '白板请求参数无效。');
}

async function body(request: IncomingMessage, type: 'json' | 'image') {
  const contentType = request.headers['content-type'] ?? '';
  const valid = type === 'json' ? /^application\/json(?:\s*;\s*charset=utf-8)?$/i : /^application\/octet-stream$/i;
  if (!valid.test(contentType) || request.headers['content-encoding']) throw new WhiteboardError(415, 'INVALID_TYPE', '请求类型不支持。');
  const max = type === 'json' ? limits.commandBytes : limits.imageBytes;
  const chunks: Buffer[] = [];
  let bytes = 0;
  const oversized = new WhiteboardError(413, 'BODY_LIMIT', '白板请求过大。');
  if (Number(request.headers['content-length']) > max) throw oversized;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > max) throw oversized;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

function parse(data: Buffer): unknown {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)); }
  catch { invalid(); }
}

function json(response: ServerResponse, status: number, value: unknown) {
  const data = JSON.stringify(value);
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(data);
}

export function createWhiteboardRequestHandler(service: WhiteboardService) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const path = url.pathname;
    const root = '/api/whiteboard';
    if (path !== root && !path.startsWith(`${root}/`)) return false;
    response.setHeader('cache-control', 'no-store');
    try {
      if (request.url !== path + url.search) invalid();
      const method = request.method ?? '';
      const allow = (...methods: string[]) => {
        if (!methods.includes(method)) throw new WhiteboardError(405, 'METHOD_NOT_ALLOWED', '白板不支持此操作。');
      };
      if (method === 'GET' && (request.headers['transfer-encoding'] || Number(request.headers['content-length']) > 0)) invalid();
      if (path !== `${root}/points` && url.search) invalid();
      if (path === root) {
        allow('GET');
        json(response, 200, service.snapshot());
      } else if (path === `${root}/commands`) {
        allow('POST');
        json(response, 200, service.apply(readWrite(parse(await body(request, 'json')))));
      } else if (path.startsWith(`${root}/commands/`)) {
        allow('GET');
        const id = path.slice(`${root}/commands/`.length);
        if (!checkSchema(WhiteboardCommandIdSchema, id)) invalid();
        json(response, 200, service.receipt(id));
      } else if (path === `${root}/points`) {
        allow('GET');
        const params = url.searchParams;
        for (const key of params.keys()) {
          if (!['before', 'limit'].includes(key) || params.getAll(key).length !== 1 || !/^(0|[1-9]\d*)$/.test(params.get(key)!)) invalid();
        }
        const before = Number(params.get('before') ?? Number.MAX_SAFE_INTEGER);
        const limit = Number(params.get('limit') ?? 20);
        if (!Number.isSafeInteger(before) || limit < 1 || limit > 50) invalid();
        json(response, 200, service.points(before, limit));
      } else if (path.startsWith(`${root}/images/`)) {
        allow('GET', 'PUT');
        const id = path.slice(`${root}/images/`.length);
        if (!checkSchema(WhiteboardImageIdSchema, id)) invalid();
        if (method === 'PUT') {
          const scope = request.headers['x-whiteboard-scope'];
          if (!checkSchema(WhiteboardScopeSchema, scope)) invalid();
          json(response, 200, await service.putImage(scope, id, await body(request, 'image')));
        } else {
          const { meta, data } = service.image(id);
          response.writeHead(200, { 'content-type': meta.mime, 'x-content-type-options': 'nosniff' });
          response.end(data);
        }
      } else throw new WhiteboardError(404, 'NOT_FOUND', '白板接口不存在。');
    } catch (error) {
      request.resume();
      const failure = error instanceof WhiteboardError ? error : new WhiteboardError(500, 'INTERNAL_ERROR', '白板读取或保存失败。');
      const { status, code, message, currentRevision } = failure;
      json(response, status, { error: { code, message, currentRevision } });
    }
    return true;
  };
}
