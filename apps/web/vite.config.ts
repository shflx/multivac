import { randomUUID } from 'node:crypto';
import type { MobileManifest } from '@multivac/contracts';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin, type ServerOptions } from 'vite';
import react from '@vitejs/plugin-react';
import { resolveRuntimeConfig, resolvePort } from '../server/src/runtime-config.ts';

function whiteboardFonts(): Plugin {
  const root = join(dirname(fileURLToPath(import.meta.resolve('@excalidraw/excalidraw'))), '../prod/fonts');
  const fonts = new Map<string, string>();
  for (const family of readdirSync(root)) {
    for (const file of readdirSync(join(root, family))) {
      if (file.endsWith('.woff2')) fonts.set(`/assets/whiteboard/fonts/${family}/${file}`, join(root, family, file));
    }
  }
  return {
    name: 'whiteboard-fonts',
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const file = fonts.get(request.url ?? '');
        if (!file) return next();
        response.writeHead(200, { 'Content-Type': 'font/woff2' }).end(readFileSync(file));
      });
    },
    generateBundle() {
      for (const [url, file] of fonts) this.emitFile({ type: 'asset', fileName: url.slice(1), source: readFileSync(file) });
    },
  };
}

function developmentServer(): ServerOptions {
  const e2ePort = process.env.MULTIVAC_E2E_API_PORT?.trim();
  if (e2ePort && process.env.MULTIVAC_PORT?.trim() && resolvePort(e2ePort) !== resolvePort(process.env.MULTIVAC_PORT)) {
    throw new Error('MULTIVAC_E2E_API_PORT 与 MULTIVAC_PORT 冲突。');
  }
  const runtime = resolveRuntimeConfig({ ...process.env,
    ...(e2ePort ? { MULTIVAC_PORT: e2ePort } : {}),
  }, 'development');
  return {
    host: '127.0.0.1',
    port: runtime.webPort,
    strictPort: true,
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${runtime.port}`,
        // 保留浏览器访问的 Host，避免局域网 GET 经回环代理后被误判为本机免登录请求。
        changeOrigin: false,
        ws: true,
        configure(proxy) {
          // 服务端中途断开事件流时，将断开传给浏览器，让客户端能及时重连。
          proxy.on('proxyRes', (proxyRes, _request, response) => {
            proxyRes.once('close', () => {
              if (!proxyRes.complete) response.destroy();
            });
          });
        },
      },
    },
  };
}

const manifest: MobileManifest = { protocol: 1, minBridge: 1, maxBridge: 1, webBuild: randomUUID() };

// 构建静态页面不解析运行实例配置；生产构建环境无需改成开发模式。
export default defineConfig(({ command }) => ({
  define: { __MOBILE_WEB_BUILD__: JSON.stringify(manifest.webBuild) },
  plugins: [react(), whiteboardFonts(), {
    name: 'mobile-manifest',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'mobile-manifest.json', source: JSON.stringify(manifest) });
    },
  }],
  resolve: { dedupe: ['react', 'react-dom'] },
  build: { rollupOptions: { output: {
    // 静态资源路由要求文件主名不含点号。
    assetFileNames: ({ names }) => names.includes('mermaid.min.js') ? 'assets/mermaid-bundle-[hash][extname]' : 'assets/[name]-[hash][extname]',
  } } },
  ...(command === 'serve' ? { server: developmentServer() } : {}),
}));
