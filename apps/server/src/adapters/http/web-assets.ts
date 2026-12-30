import { sendText } from './text-response.js';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, resolve, sep } from 'node:path';

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };
const BOARD_FONT = /^\/assets\/whiteboard\/fonts\/(?:Assistant|Cascadia|ComicShanns|Excalifont|Liberation|Lilita|Nunito|Virgil|Xiaolai)\/[A-Za-z0-9_-]+\.woff2$/u;
const ASSET_PATH = /^\/assets\/(?!.*\.\.)[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:m?js|css|svg|png|woff2)$/u;

// 不透明来源的沙箱 iframe 会发送字面量 Origin: null。只接收 Vite 输出的两个固定脚本类型。
export function isDiagramScript(request: IncomingMessage): boolean {
  return request.method === 'GET' && request.headers.origin === 'null'
    && request.headers['sec-fetch-dest'] === 'script' && request.headers['sec-fetch-mode'] === 'no-cors'
    && /^\/assets\/mermaid-(?:bundle|frame)-[A-Za-z0-9_-]{8,64}\.js$/u.test(request.url ?? '');
}

/** 固定构建目录的公开入口；不把任意 URL 当成文件路径或 SPA 路由。 */
export function createWebAssetsHandler(root: string) {
  const directory = resolve(root);
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    // 检查原始路径，避免 URL 解析先折叠点路径段或反斜杠。
    const target = request.url;
    if (!target || !['GET', 'HEAD'].includes(request.method ?? '')) return false;
    const path = target === '/' ? '/index.html' : target;
    if (!['/index.html', '/multivac.svg', '/favicon.ico'].includes(path) && !ASSET_PATH.test(path) && !BOARD_FONT.test(path)) return false;
    const filename = join(directory, path.slice(1));
    if (!filename.startsWith(`${directory}${sep}`)) return false;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      const rootInfo = await lstat(directory);
      if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return false;
      let parent = directory;
      for (const segment of path.slice(1).split('/')) {
        parent = join(parent, segment);
        if ((await lstat(parent)).isSymbolicLink()) return false;
      }
      handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
      const info = await handle.stat();
      if (!info.isFile() || info.size > 10 * 1024 * 1024) return false;
      const extension = path.slice(path.lastIndexOf('.'));
      const hashed = /^\/assets\/[^/]+-[A-Za-z0-9_-]{8}\.[^.]+$/u.test(path);
      const headers = { 'content-type': TYPES[extension] ?? 'application/octet-stream',
        'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-store',
        'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data: https:; connect-src 'self'; font-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" };
      if (headers['content-type'].startsWith('text/')) {
        await sendText(request, response, await handle.readFile(), headers);
      } else {
        const data = request.method === 'HEAD' ? undefined : await handle.readFile();
        response.writeHead(200, { ...headers, 'content-length': info.size });
        response.end(data);
      }
      return true;
    } catch { return false; }
    finally { await handle?.close(); }
  };
}
