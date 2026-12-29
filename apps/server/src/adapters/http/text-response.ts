import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { isRemoteRequest } from './remote-policy.js';

const compress = promisify(gzip);

function acceptsGzip(header = ''): boolean {
  let wildcard = false;
  for (const token of header.split(',')) {
    const match = /^\s*(gzip|\*)\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/iu.exec(token);
    if (!match) continue;
    const accepted = Number(match[2] ?? 1) > 0;
    if (match[1] !== '*') return accepted;
    wildcard = accepted;
  }
  return wildcard;
}

/** 只用于完整文本；不拦截流式、二进制、换票或错误响应。 */
export async function sendText(request: IncomingMessage, response: ServerResponse, data: Buffer, headers: Record<string, string>) {
  const encoded = data.length >= 1024 && acceptsGzip(request.headers['accept-encoding']);
  const body = encoded ? await compress(data) : data;
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(200, { ...headers, vary: 'Accept-Encoding', 'content-length': body.length,
    ...(encoded ? { 'content-encoding': 'gzip' } : {}) });
  response.end(request.method === 'HEAD' ? undefined : body);
}

export async function sendList(request: IncomingMessage, response: ServerResponse, value: unknown, revalidate = false) {
  const data = Buffer.from(JSON.stringify(value));
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
  // 本机版本缓存保存原始 JSON，不让编码后的字节进入缓存。
  if (isRemoteRequest(request)) {
    if (revalidate) {
      const etag = `W/"${createHash('sha256').update(data).digest('base64url')}"`;
      if (request.headers['if-none-match'] === etag) {
        response.writeHead(304, { ...headers, etag, vary: 'Accept-Encoding' });
        response.end();
        return;
      }
      return sendText(request, response, data, { ...headers, etag });
    }
    return sendText(request, response, data, headers);
  }
  response.writeHead(200, { ...headers, 'content-length': data.length });
  response.end(data);
}
