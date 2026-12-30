import type { IncomingMessage } from 'node:http';
import { DEFAULT_MULTIVAC_WEB_PORT } from '../../runtime-config.js';

const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '[::1]'] as const;
const LOOPBACK_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOCAL_HOST_PATTERN = /^(127\.0\.0\.1|localhost|\[::1\])(?::([0-9]{1,5}))?$/i;

export interface LocalEntry {
  hostOrigin: string;
  browserOrigin: string;
}

/** 完整入口白名单：生产只使用当前 API 端口；开发另登记保留 Host 的 Vite 代理入口。 */
export function localEntries(mode: 'development' | 'production', port: number, webPort = DEFAULT_MULTIVAC_WEB_PORT): LocalEntry[] {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('本机入口端口无效。');
  return [...new Set(mode === 'development' ? [port, webPort] : [port])].flatMap(entryPort => LOCAL_HOSTS.map(host => {
    const origin = new URL(`http://${host}:${entryPort}`).origin;
    return { hostOrigin: origin, browserOrigin: origin };
  }));
}

/** 解析本机回环 Host 头，避免热路径构造 URL 对象；与 URL 规范化保持一致。 */
function parseLocalHost(host: string): { origin: string; port: number } | null {
  const match = LOCAL_HOST_PATTERN.exec(host);
  if (!match) return null;
  const hostname = match[1]!.toLowerCase();
  const portText = match[2];
  let port = 80;
  if (portText !== undefined) {
    // 拒绝前导零等与 URL.host 规范化不一致的端口写法。
    if (portText.length > 1 && portText.startsWith('0')) return null;
    port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  const normalizedHost = port === 80 ? hostname : `${hostname}:${port}`;
  return { origin: `http://${normalizedHost}`, port };
}

function originUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' || !LOCAL_HOSTS.includes(url.hostname as typeof LOCAL_HOSTS[number]) || url.origin !== value || url.username || url.password) return null;
    return url;
  } catch { return null; }
}

/** 不使用转发头推断实际对端、协议或端口。HTTP 与 upgrade 共用此规则。 */
export class LocalEntryPolicy {
  private readonly entriesByHost = new Map<string, Set<string>>();

  constructor(entries: readonly LocalEntry[] = []) {
    for (const entry of entries) {
      if (!originUrl(entry.hostOrigin) || !originUrl(entry.browserOrigin)) throw new Error('本机入口必须是完整的回环 HTTP origin。');
      let allowed = this.entriesByHost.get(entry.hostOrigin);
      if (!allowed) {
        allowed = new Set();
        this.entriesByHost.set(entry.hostOrigin, allowed);
      }
      allowed.add(entry.browserOrigin);
    }
  }

  private accepts(request: IncomingMessage, check: 'required' | 'optional' | 'asset-host'): boolean {
    if (!LOOPBACK_PEERS.has(request.socket.remoteAddress ?? '')) return false;
    const rawHeaders = request.rawHeaders;
    if (rawHeaders) {
      let hostCount = 0;
      let originCount = 0;
      for (let index = 0; index < rawHeaders.length; index += 2) {
        const lower = rawHeaders[index]!.toLowerCase();
        if (lower === 'host' && ++hostCount > 1) return false;
        if (lower === 'origin' && ++originCount > 1) return false;
      }
    }
    // 当前服务是原生 HTTP；不依据 X-Forwarded-Proto 接受 HTTPS 本机身份。
    if ((request.socket as { encrypted?: boolean }).encrypted) return false;
    const host = request.headers.host;
    if (!host) return false;
    const endpoint = parseLocalHost(host);
    if (!endpoint) return false;
    const listenerPort = request.socket.localPort;
    // 动态监听端口也只允许 Host 指向这个真实监听器；额外代理入口必须明确登记。
    const direct = listenerPort !== undefined && endpoint.port === listenerPort;
    const registeredOrigins = this.entriesByHost.get(endpoint.origin);
    if (!direct && !registeredOrigins) return false;
    const origin = request.headers.origin;
    if (check === 'asset-host') return true;
    if (origin === undefined) return check === 'optional';
    if (direct && origin === endpoint.origin) return true;
    return registeredOrigins?.has(origin) ?? false;
  }

  allows(request: IncomingMessage, requireOrigin = false): boolean {
    return this.accepts(request, requireOrigin ? 'required' : 'optional');
  }

  /** 只验证公开资源的主机与对端，不用于 API 的本机身份判断。 */
  allowsAssetHost(request: IncomingMessage): boolean {
    return this.accepts(request, 'asset-host');
  }
}
