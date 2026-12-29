import type { IncomingMessage, ServerResponse } from 'node:http';
import { MobileEmpty, MobileFinish, MobileId, MobileOrigin, MobilePair, MobilePush, MobileQrRequest, MobileStart,
  type MobileSession } from '@multivac/contracts';
import QRCode from 'qrcode';
import type { Static, TSchema } from 'typebox';
import { MobileError, type MobileAccessService } from '../../application/mobile-access-service.js';
import { checkSchema } from '../../modules/validation.js';
import { accessError, type RemoteAccess } from './remote-access.js';

const methods = new Map([
  ['devices', 'GET'], ['pairing-qr', 'POST'], ['revoke', 'POST'], ['challenge', 'POST'],
  ['pair', 'POST'], ['session', 'POST'], ['push', 'PUT'], ['unpair', 'POST'],
]);
const limit = 16 * 1024;

async function readBody(request: IncomingMessage): Promise<unknown> {
  if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw new MobileError(415, 'INVALID_REQUEST');
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += data.length;
    if (bytes > limit) {
      request.resume();
      throw new MobileError(413, 'BODY_TOO_LARGE');
    }
    chunks.push(data);
  }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw new MobileError(400, 'INVALID_REQUEST'); }
}

function parse<T extends TSchema>(schema: T, value: unknown): Static<T> {
  if (!checkSchema(schema, value)) throw new MobileError(400, 'INVALID_REQUEST');
  return value;
}

function respond(response: ServerResponse, body: unknown): void {
  response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
}

function portMatches(request: IncomingMessage, origin: string): boolean {
  return Number(new URL(origin).port || 80) === request.socket.localPort;
}

/** 只在原 identify 通过后分派；不注册为获准的远程业务路由。 */
export function createMobileRequestHandler(service: MobileAccessService, remote: RemoteAccess) {
  return async (request: IncomingMessage, response: ServerResponse, path: string): Promise<void> => {
    try {
      if (request.url !== path || !path.startsWith('/api/mobile/')) throw new MobileError(400, 'INVALID_REQUEST');
      const suffix = path.slice('/api/mobile/'.length);
      const id = /^devices\/([^/]+)\/revoke$/.exec(suffix)?.[1];
      const action = id ? 'revoke' : suffix;
      if (action === 'revoke' && !id || !methods.has(action)) throw new MobileError(404, 'NOT_FOUND');
      if (methods.get(action) !== request.method) throw new MobileError(405, 'METHOD_NOT_ALLOWED');
      const local = action === 'devices' || action === 'revoke' || action === 'pairing-qr';
      const revision = service.configuration;
      const check = () => {
        if (revision !== service.configuration) throw new MobileError(403, 'ACCESS_DENIED');
        if (local) {
          if (!remote.allowsLocalEntry(request, action !== 'devices')) throw new MobileError(403, 'ACCESS_DENIED');
          return;
        }
        const { origin, host, cookie } = request.headers;
        if (cookie !== undefined || !checkSchema(MobileOrigin, origin) || new URL(origin).host !== host ||
          !portMatches(request, origin) || remote.identify(request)?.kind !== 'remote' ||
          request.headersDistinct.host?.length !== 1 || request.headersDistinct.origin?.length !== 1) {
          throw new MobileError(403, 'ACCESS_DENIED');
        }
      };
      check();
      if (action === 'devices') {
        if (request.headers['transfer-encoding'] || Number(request.headers['content-length'] ?? 0)) throw new MobileError(400, 'INVALID_REQUEST');
        return respond(response, service.devices());
      }
      const body = await readBody(request);
      check();
      const origin = request.headers.origin!;
      switch (action) {
        case 'pairing-qr': {
          const input = parse(MobileQrRequest, body);
          if (!portMatches(request, input.origin)) throw new MobileError(409, 'ORIGIN_MISMATCH');
          const qr = service.qr(input.origin);
          const png = await QRCode.toBuffer(JSON.stringify(qr), { type: 'png' });
          check();
          service.checkPair(qr.deviceId, qr.origin);
          response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store', 'x-pair-expires-at': qr.expiresAt });
          response.end(png);
          return;
        }
        case 'revoke':
          parse(MobileEmpty, body);
          service.revoke(parse(MobileId, id));
          break;
        case 'challenge': {
          const start = parse(MobileStart, body);
          if (start.origin !== origin) throw new MobileError(403, 'ACCESS_DENIED');
          return respond(response, service.challenge(start, request.socket.remoteAddress ?? 'unknown'));
        }
        case 'pair': service.pair(origin, parse(MobilePair, body)); break;
        case 'session': {
          const { deviceId, generation, webBuild, pushConfigured } = service.session(origin, parse(MobileFinish, body));
          const ticket = remote.issueDevice(request, deviceId, generation);
          if (!ticket) throw new MobileError(429, 'LOGIN_RATE_LIMITED');
          const { cookie, ...metadata } = ticket;
          response.setHeader('set-cookie', cookie);
          return respond(response, { ...metadata, webBuild, pushConfigured } satisfies MobileSession);
        }
        case 'unpair': service.unpair(origin, parse(MobileFinish, body)); break;
        case 'push':
          await service.register(origin, parse(MobilePush, body));
          check();
          break;
      }
      respond(response, { ok: true });
    } catch (error) {
      const { status, code } = error instanceof MobileError ? error : new MobileError(503, 'MOBILE_UNAVAILABLE');
      if (status === 429) response.setHeader('retry-after', '60');
      accessError(response, status, code, '手机设备请求未完成，请检查配对和连接状态。');
    }
  };
}
