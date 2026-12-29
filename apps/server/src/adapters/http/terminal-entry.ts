import { terminalUnavailable, type TerminalHost } from '../../host/pty.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { RemoteAccess, accessError } from './remote-access.js';
import { isRemoteRequest } from './remote-policy.js';

export function isMobileRequest(request: IncomingMessage): boolean {
  return request.headers['sec-ch-ua-mobile'] === '?1' || /Android|iPhone|iPad|iPod|Mobile/iu.test(request.headers['user-agent'] ?? '');
}

export function isTerminalPath(path: string): boolean {
  return path === '/api/terminals' || path.startsWith('/api/terminals/');
}

/** 只检查本机桌面身份和来源。未安装终端的桌面仍能使用日常的会话、任务。 */
export function terminalSourceDenial(request: IncomingMessage, access: RemoteAccess): string | null {
  const identity = access.identify(request);
  if (identity?.kind !== 'local' || !identity.authenticated || isRemoteRequest(request) || !access.allowsLocalEntry(request, true)) {
    return '终端只允许有效的本机桌面来源。';
  }
  if (isMobileRequest(request)) {
    return '终端仅支持本机桌面。';
  }
  return null;
}

/** 必须在读取终端、创建进程或附着前调用。HTTP 与 upgrade 采用相同身份及来源门禁。 */
export function terminalEntryDenial(request: IncomingMessage, access: RemoteAccess,
  host: TerminalHost = process): string | null {
  return terminalSourceDenial(request, access) ?? terminalUnavailable(host);
}

export function guardTerminalHttp(request: IncomingMessage, response: ServerResponse, access: RemoteAccess, host?: TerminalHost): boolean {
  const denial = terminalEntryDenial(request, access, host);
  if (denial === null) return true;
  accessError(response, 403, 'ACCESS_DENIED', denial);
  return false;
}

/** ws 的 noServer 升级回调须先调用此守卫，通过后才查 terminalId 或调用 handleUpgrade。 */
export function guardTerminalUpgrade(request: IncomingMessage, socket: Duplex, access: RemoteAccess, host?: TerminalHost): boolean {
  const denial = terminalEntryDenial(request, access, host);
  if (denial === null) return true;
  const body = JSON.stringify({ error: { code: 'ACCESS_DENIED', message: denial } });
  socket.end(`HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  return false;
}
