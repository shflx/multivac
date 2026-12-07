import type { IncomingMessage, ServerResponse } from 'node:http';
import { NOTE_ACCESS_HEADER, NOTE_GRANTS_HEADER, NOTE_WINDOW_HEADER } from '@multivac/contracts';

const MAX_CACHE_ENTRIES = 256;
const MAX_CACHED_BODY_BYTES = 2 * 1024 * 1024;

interface CachedJsonResponse {
  contentType: string;
  body: Buffer;
}

export interface ReadResponseCacheOptions {
  /** 返回当前 SQLite 数据库的写版本令牌；任意写入都会改变该令牌并立即使缓存失效。 */
  readVersion: () => string;
  /** 存在受密码保护的笔记时，绕过涉及笔记/会话/事件的只读响应缓存，保持逐请求凭证校验。 */
  hasProtectedNotes?: () => boolean;
  /** 存在带到期时间的待处理请求（如待审批 MCP）时，绕过 Inbox 缓存以免掩盖实时过期。 */
  hasExpiringInbox?: () => boolean;
}

/**
 * 判定请求路径是否属于纯 SQLite 只读 GET 接口（不依赖实时时钟、内存会话分支或本地文件系统）。
 * 仅对显式白名单路径启用版本化响应缓存，防止误缓存动态接口。
 */
function isCacheablePath(
  path: string,
  rawUrl: string,
  hasProtectedNotes: boolean,
  hasExpiringInbox: boolean,
): boolean {
  switch (path) {
    case '/api/workspaces':
    case '/api/projects':
    case '/api/tasks':
    case '/api/task-groups':
    case '/api/processes':
    case '/api/subagents':
    case '/api/preferences':
    case '/api/authorization-requests':
    case '/api/authorization-grants':
    case '/api/task-requests':
    case '/api/reading/books':
    case '/api/reading/discussions':
    case '/api/reading/collection-targets':
    case '/api/reading/collections':
    case '/api/skills':
    case '/api/schedules':
    case '/api/notification-channels':
      return true;
    case '/api/sessions':
      return !rawUrl.includes('workspace=recent');
    case '/api/inbox':
      return !hasExpiringInbox;
    case '/api/notes':
    case '/api/assistant/page-state':
    case '/api/assistant/tools':
    case '/api/assistant/events':
      return !hasProtectedNotes;
    default:
      break;
  }

  if (path.startsWith('/api/projects/')) {
    return path.indexOf('/', '/api/projects/'.length) === -1;
  }
  if (path.startsWith('/api/workspaces/')) {
    return path.endsWith('/scene') && path !== '/api/workspaces/recent/scene';
  }
  if (path.startsWith('/api/tasks/')) {
    const rest = path.slice('/api/tasks/'.length);
    const slash = rest.indexOf('/');
    if (slash === -1) return true;
    const sub = rest.slice(slash + 1);
    return sub === 'relations' || sub === 'requests';
  }
  if (path.startsWith('/api/task-requests/')) {
    return path.indexOf('/', '/api/task-requests/'.length) === -1;
  }
  if (path.startsWith('/api/inbox/')) {
    return !hasExpiringInbox && path.indexOf('/', '/api/inbox/'.length) === -1;
  }
  if (hasProtectedNotes) return false;
  if (path.startsWith('/api/notes/')) {
    const rest = path.slice('/api/notes/'.length);
    const slash = rest.indexOf('/');
    return slash === -1 || rest.slice(slash + 1) === 'versions';
  }
  if (path.startsWith('/api/sessions/')) {
    const rest = path.slice('/api/sessions/'.length);
    const slash = rest.indexOf('/');
    if (slash === -1) return false;
    const sub = rest.slice(slash + 1);
    return sub === 'page-state' || sub === 'tools' || sub === 'events';
  }
  return false;
}

/**
 * 强一致的写版本化只读 JSON 响应缓存：
 * - 缓存键严格绑定 SQLite 写版本与完整请求 URL；
 * - 数据库发生任何本地或外部写入时版本号立即递增并清空缓存，保证零脏读；
 * - 仅缓存本机、非加密、200 OK JSON 响应，避免重复 SQL 扫描与大对象 JSON 序列化。
 */
export class ReadResponseCache {
  private lastVersion = '';
  private cachedHasProtectedNotes: boolean | undefined;
  private cachedHasExpiringInbox: boolean | undefined;
  private readonly entries = new Map<string, CachedJsonResponse>();

  constructor(private readonly options: ReadResponseCacheOptions) {}

  private syncVersion(): string {
    const version = this.options.readVersion();
    if (version !== this.lastVersion) {
      this.entries.clear();
      this.cachedHasProtectedNotes = undefined;
      this.cachedHasExpiringInbox = undefined;
      this.lastVersion = version;
    }
    return version;
  }

  private hasProtectedNotes(): boolean {
    if (this.cachedHasProtectedNotes === undefined) {
      this.cachedHasProtectedNotes = this.options.hasProtectedNotes?.() ?? false;
    }
    return this.cachedHasProtectedNotes;
  }

  private hasExpiringInbox(): boolean {
    if (this.cachedHasExpiringInbox === undefined) {
      this.cachedHasExpiringInbox = this.options.hasExpiringInbox?.() ?? false;
    }
    return this.cachedHasExpiringInbox;
  }

  /**
   * 尝试命中缓存并直接写出响应；未命中时返回用于包裹本次响应捕获的函数（不适合缓存时返回 null）。
   */
  tryServe(
    request: IncomingMessage,
    response: ServerResponse,
    path: string,
    remote: boolean,
  ): { hit: true } | { hit: false; capture?: (execute: () => Promise<void>) => Promise<void> } {
    if (remote || request.method !== 'GET') return { hit: false };
    if (
      request.headers[NOTE_ACCESS_HEADER] !== undefined ||
      request.headers[NOTE_WINDOW_HEADER] !== undefined ||
      request.headers[NOTE_GRANTS_HEADER] !== undefined
    ) {
      return { hit: false };
    }
    const rawUrl = request.url ?? '/';
    const version = this.syncVersion();
    const hasProtectedNotes = this.hasProtectedNotes();
    const hasExpiringInbox = (path === '/api/inbox' || path.startsWith('/api/inbox/'))
      ? this.hasExpiringInbox()
      : false;
    if (!isCacheablePath(path, rawUrl, hasProtectedNotes, hasExpiringInbox)) return { hit: false };

    const cached = this.entries.get(rawUrl);
    if (cached) {
      response.writeHead(200, {
        'content-type': cached.contentType,
        'content-length': cached.body.length,
        'cache-control': 'no-store',
      });
      response.end(cached.body);
      return { hit: true };
    }

    return {
      hit: false,
      capture: async (execute: () => Promise<void>) => {
        let statusCode = 200;
        let contentType: string | undefined;
        let hasSetCookie = false;
        let totalBytes = 0;
        let overflow = false;
        const chunks: Buffer[] = [];

        const origWriteHead = response.writeHead.bind(response);
        const origWrite = response.write.bind(response);
        const origEnd = response.end.bind(response);

        const inspectHeaders = (headers: unknown) => {
          if (!headers || typeof headers !== 'object') return;
          if (Array.isArray(headers)) {
            for (let i = 0; i < headers.length; i += 2) {
              const name = String(headers[i]).toLowerCase();
              if (name === 'content-type') contentType = String(headers[i + 1]);
              else if (name === 'set-cookie') hasSetCookie = true;
            }
            return;
          }
          for (const [key, val] of Object.entries(headers as Record<string, unknown>)) {
            const lower = key.toLowerCase();
            if (lower === 'content-type' && val !== undefined) contentType = String(val);
            else if (lower === 'set-cookie') hasSetCookie = true;
          }
        };

        const recordChunk = (chunk: unknown, encoding?: BufferEncoding) => {
          if (overflow || chunk === undefined || chunk === null || typeof chunk === 'function') return;
          const buf = Buffer.isBuffer(chunk)
            ? chunk
            : typeof chunk === 'string'
              ? Buffer.from(chunk, encoding ?? 'utf8')
              : chunk instanceof Uint8Array
                ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
                : null;
          if (!buf) { overflow = true; return; }
          totalBytes += buf.length;
          if (totalBytes > MAX_CACHED_BODY_BYTES) { overflow = true; chunks.length = 0; return; }
          chunks.push(buf);
        };

        response.writeHead = ((status: number, ...args: unknown[]) => {
          statusCode = status;
          if (args.length === 1 && typeof args[0] === 'object') inspectHeaders(args[0]);
          else if (args.length >= 2 && typeof args[1] === 'object') inspectHeaders(args[1]);
          return (origWriteHead as (...a: unknown[]) => ServerResponse)(status, ...args);
        }) as ServerResponse['writeHead'];

        response.write = ((chunk: unknown, encoding?: unknown, cb?: unknown) => {
          recordChunk(chunk, typeof encoding === 'string' ? encoding as BufferEncoding : undefined);
          return (origWrite as (...a: unknown[]) => boolean)(chunk, encoding, cb);
        }) as ServerResponse['write'];

        response.end = ((chunk?: unknown, encoding?: unknown, cb?: unknown) => {
          recordChunk(chunk, typeof encoding === 'string' ? encoding as BufferEncoding : undefined);
          if (!contentType) {
            const ct = response.getHeader('content-type');
            if (ct !== undefined) contentType = String(ct);
          }
          if (!hasSetCookie && response.getHeader('set-cookie') !== undefined) hasSetCookie = true;
          const result = (origEnd as (...a: unknown[]) => ServerResponse)(chunk, encoding, cb);
          if (
            !overflow &&
            !hasSetCookie &&
            statusCode === 200 &&
            contentType &&
            contentType.toLowerCase().startsWith('application/json') &&
            this.options.readVersion() === version &&
            !(this.options.hasProtectedNotes?.() ?? false)
          ) {
            if (this.lastVersion === version) {
              if (this.entries.size >= MAX_CACHE_ENTRIES) {
                const oldest = this.entries.keys().next().value;
                if (oldest !== undefined) this.entries.delete(oldest);
              }
              const body = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
              this.entries.set(rawUrl, { contentType, body });
            }
          }
          return result;
        }) as ServerResponse['end'];

        await execute();
      },
    };
  }
}
