import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AccessIdentity } from '@multivac/contracts';
import { LocalEntryPolicy } from './local-entry-policy.js';

export const REMOTE_COOKIE = 'multivac_remote';
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const LOGIN_TTL = 12 * 60 * 60 * 1000;
const MAX_LOGINS = 256;

export interface RemoteAccessConfig {
  enabled: boolean;
  token: string;
  /** 留空时按请求 Host 校验同源，允许局域网、Tailscale 等多个入口。 */
  origin: string;
  host: string;
}
export type RequestAccess =
  | { kind: 'local'; authenticated: true; loginKey: null }
  | { kind: 'remote'; authenticated: false; loginKey: null }
  | { kind: 'device'; authenticated: true; loginKey: string; deviceId: string; generation: number };
export type SignedIn = Extract<RequestAccess, { authenticated: true }>;
export type Device = Extract<RequestAccess, { kind: 'device' }>;
export interface AccessPort {
  identify(request: IncomingMessage): RequestAccess | null;
  bind(access: SignedIn, close: () => void): () => void;
  current(access: Device): boolean;
}
interface DeviceAccess {
  configure(config: Readonly<RemoteAccessConfig>): void;
  connected(deviceId: string, generation: number, now: number, issued: boolean): boolean;
  active(deviceId: string, generation: number): boolean;
  pause(): void;
}
interface Login {
  deviceId: string;
  generation: number;
  host: string;
  origin: string;
  expires: number;
  connections: Set<() => void>;
  timer: ReturnType<typeof setTimeout>;
}

function key(value: string): string { return createHash('sha256').update(value).digest('hex'); }
function validOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && url.origin === value && !url.username && !url.password;
  } catch { return false; }
}
function validateRemoteEndpoint(config: RemoteAccessConfig): void {
  if (config.enabled && config.origin && !validOrigin(config.origin)) throw new Error('MULTIVAC_REMOTE_ORIGIN 必须是完整的 http/https origin，不含路径或凭据，或留空允许多个入口。');
  if (config.enabled && config.origin && LOCAL_HOSTS.has(new URL(config.origin).hostname)) throw new Error('远程 origin 需使用局域网地址或专用域名，本机 localhost 入口保留完整功能。');
  if (config.enabled && !config.host.trim()) throw new Error('远程监听地址不能为空。');
}
export function validateRemoteConfig(config: RemoteAccessConfig): RemoteAccessConfig {
  if (config.enabled && (Buffer.byteLength(config.token) < 32 || !config.token.trim() || Buffer.byteLength(config.token) > 4096)) {
    throw new Error('开启远程访问需要 32 至 4096 字节的非空 token。');
  }
  validateRemoteEndpoint(config);
  return { ...config };
}
export function remoteConfigFromEnvironment(environment: NodeJS.ProcessEnv, defaultToken?: () => string): RemoteAccessConfig {
  const enabled = environment.MULTIVAC_REMOTE_ENABLED === '1';
  if (environment.MULTIVAC_REMOTE_ENABLED && !['0', '1'].includes(environment.MULTIVAC_REMOTE_ENABLED)) {
    throw new Error('MULTIVAC_REMOTE_ENABLED 只能是 0 或 1。');
  }
  const config = { enabled, token: environment.MULTIVAC_REMOTE_TOKEN ?? '',
    origin: environment.MULTIVAC_REMOTE_ORIGIN ?? '', host: environment.MULTIVAC_REMOTE_HOST?.trim() || '0.0.0.0' };
  // 错误入口配置先报错；关闭访问或显式提供 token 时不读取/创建默认凭据。
  validateRemoteEndpoint(config);
  if (enabled && !config.token && defaultToken) config.token = defaultToken();
  return validateRemoteConfig(config);
}
function credentials(request: IncomingMessage, cookieName: string): string[] {
  return (request.headers.cookie ?? '').split(';').map(entry => entry.trim()).filter(entry => entry.startsWith(`${cookieName}=`));
}
export function accessError(response: ServerResponse, status: number, code: string, message: string): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify({ error: { code, message } }));
}
function json(response: ServerResponse, value: AccessIdentity | { ok: true }): void {
  response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(value));
}

export class RemoteAccess implements AccessPort {
  private config: RemoteAccessConfig;
  private readonly logins = new Map<string, Login>();
  private devices?: DeviceAccess;

  constructor(config: RemoteAccessConfig, private readonly now: () => number = Date.now,
    private readonly cookieName: string = REMOTE_COOKIE,
    private readonly localPolicy: LocalEntryPolicy = new LocalEntryPolicy()) {
    if (!/^multivac_remote(?:_[a-f0-9]{24})?$/u.test(cookieName)) throw new Error('实例登录 Cookie 名无效。');
    this.config = validateRemoteConfig(config);
  }
  attachDevices(devices: DeviceAccess): void {
    if (this.devices) throw new Error('手机身份服务已登记。');
    this.devices = devices;
    devices.configure(this.settings());
  }
  revokeDevice(deviceId: string): void {
    for (const [key, login] of this.logins) if (login.deviceId === deviceId) this.revoke(key);
  }
  revokeDevices(): void { for (const loginKey of this.logins.keys()) this.revoke(loginKey); }
  settings(): Readonly<RemoteAccessConfig> { return { ...this.config }; }
  configure(config: RemoteAccessConfig): void {
    const next = validateRemoteConfig(config);
    if (next.enabled !== this.config.enabled || next.token !== this.config.token || next.origin !== this.config.origin) this.revokeDevices();
    this.config = next;
    this.devices?.configure(next);
  }
  close(): void {
    this.config = { ...this.config, enabled: false };
    this.devices?.pause();
    this.revokeDevices();
  }
  private revoke(loginKey: string): void {
    const login = this.logins.get(loginKey);
    if (!login) return;
    this.logins.delete(loginKey);
    clearTimeout(login.timer);
    for (const close of login.connections) close();
    login.connections.clear();
  }
  private remoteHost(request: IncomingMessage): string | null {
    const host = request.headers.host?.toLowerCase();
    if (!host) return null;
    try {
      const url = new URL(`http://${host}`);
      // Host 只能是主机与端口，不能携带凭据、路径或转发头中的本机身份。
      if (url.username || url.password || url.pathname !== '/' || url.search || url.hash || LOCAL_HOSTS.has(url.hostname)) return null;
      if (host !== url.host && host !== `${url.host}:80`) return null;
      return host;
    } catch { return null; }
  }
  private configuredHost(request: IncomingMessage): string | null {
    if (!this.config.enabled) return null;
    const distinct = request.headersDistinct;
    if ((distinct?.host?.length ?? 0) > 1 || (distinct?.origin?.length ?? 0) > 1) return null;
    const host = this.remoteHost(request);
    if (this.config.origin && host !== new URL(this.config.origin).host.toLowerCase()) return null;
    return host;
  }
  /** 公开的构建资源只绑定启用的入口；此判断不创建登录或本机身份。 */
  allowsAssetHost(request: IncomingMessage): boolean {
    return this.localPolicy.allowsAssetHost(request) || this.configuredHost(request) !== null;
  }
  private sameOrigin(request: IncomingMessage): boolean {
    const host = this.configuredHost(request);
    if (!host) return false;
    const origin = request.headers.origin;
    // 导航与图片通常没有 Origin；写请求必须提供有效的同源 Origin。
    if (origin === undefined) return ['GET', 'HEAD'].includes(request.method ?? '');
    if (!validOrigin(origin)) return false;
    if (this.config.origin) return origin === this.config.origin;
    const url = new URL(origin);
    return url.host.toLowerCase() === new URL(`${url.protocol}//${host}`).host.toLowerCase();
  }
  allowsLocalEntry(request: IncomingMessage, requireOrigin = false): boolean {
    return credentials(request, this.cookieName).length === 0 && this.localPolicy.allows(request, requireOrigin);
  }
  identify(request: IncomingMessage): RequestAccess | null {
    if (this.allowsLocalEntry(request)) return { kind: 'local', authenticated: true, loginKey: null };
    if (!this.sameOrigin(request)) return null;
    const anonymous: RequestAccess = { kind: 'remote', authenticated: false, loginKey: null };
    const entries = credentials(request, this.cookieName);
    const value = entries.length === 1 ? entries[0]!.slice(this.cookieName.length + 1) : '';
    if (!/^[A-Za-z0-9_-]{43}$/u.test(value)) return anonymous;
    const loginKey = key(value), login = this.logins.get(loginKey);
    if (!login || login.host !== this.remoteHost(request) ||
      (request.headers.origin !== undefined && request.headers.origin !== login.origin)) return anonymous;
    const { deviceId, generation } = login, now = this.now();
    if (login.expires <= now || !this.devices?.connected(deviceId, generation, now, false)) {
      this.revoke(loginKey);
      return anonymous;
    }
    return { kind: 'device', authenticated: true, loginKey, deviceId, generation };
  }
  current({ loginKey, deviceId, generation }: Device): boolean {
    const login = this.logins.get(loginKey);
    if (!login || login.deviceId !== deviceId || login.generation !== generation) return false;
    if (this.config.enabled && login.expires > this.now() && this.devices?.active(deviceId, generation)) return true;
    this.revoke(loginKey);
    return false;
  }
  /** 各个 SSE 绑定具体登录，撤销时同步清理订阅及传输队列。 */
  bind(access: SignedIn, close: () => void): () => void {
    if (access.kind === 'local') return () => {};
    if (!this.current(access)) { close(); return () => {}; }
    const login = this.logins.get(access.loginKey)!;
    login.connections.add(close);
    return () => login.connections.delete(close);
  }
  private cookie(request: IncomingMessage, value: string, expired = false): string {
    const secure = request.headers.origin?.startsWith('https:');
    return `${this.cookieName}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${expired ? 0 : LOGIN_TTL / 1000}${secure ? '; Secure' : ''}`;
  }
  issueDevice(request: IncomingMessage, deviceId: string, generation: number) {
    if (!request.headers.origin || request.headers.cookie !== undefined || !this.sameOrigin(request)) throw new Error('ACCESS_DENIED');
    const now = this.now();
    for (const [loginKey, login] of this.logins) if (login.expires <= now) this.revoke(loginKey);
    if (this.logins.size >= MAX_LOGINS && ![...this.logins.values()].some(login => login.deviceId === deviceId)) return null;
    if (!this.devices?.connected(deviceId, generation, now, true)) throw new Error('DEVICE_INVALID');
    this.revokeDevice(deviceId);
    const credential = randomBytes(32).toString('base64url'), loginKey = key(credential);
    const timer = setTimeout(() => this.revoke(loginKey), LOGIN_TTL); timer.unref();
    const expires = now + LOGIN_TTL;
    this.logins.set(loginKey, { deviceId, generation, host: this.remoteHost(request)!, origin: request.headers.origin,
      expires, connections: new Set(), timer });
    return { cookie: this.cookie(request, credential), cookieName: this.cookieName,
      expiresAt: new Date(expires).toISOString(), serverTime: new Date(now).toISOString() };
  }

  handle(request: IncomingMessage, response: ServerResponse, access: RequestAccess): boolean {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    if (path === '/api/access/login') {
      accessError(response, 404, 'NOT_FOUND', '接口不存在。'); return true;
    }
    if (path !== '/api/access' && path !== '/api/access/logout') return false;
    if (request.url !== path) {
      accessError(response, 400, 'INVALID_REQUEST', '身份接口不接受 URL 参数。'); return true;
    }
    if (path === '/api/access' && request.method === 'GET') {
      json(response, access.kind === 'remote' ? { kind: 'remote', authenticated: false, remoteEnabled: this.config.enabled }
        : { kind: access.kind, authenticated: true });
      return true;
    }
    if (path !== '/api/access/logout' || request.method !== 'POST' || access.kind !== 'device' || !this.sameOrigin(request)) {
      accessError(response, 403, 'ACCESS_DENIED', '该操作仅供同源设备注销使用。'); return true;
    }
    this.revoke(access.loginKey);
    response.setHeader('set-cookie', this.cookie(request, '', true)); json(response, { ok: true }); return true;
  }
}
