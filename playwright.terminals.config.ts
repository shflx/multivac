import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';
import base from './playwright.config.js';
/** 终端用生产静态资源做本机同源测试，不依赖固定的 Vite 开发端口。运行前构建 web。 */
export default defineConfig({ ...base,
  testMatch: 'terminals*.spec.ts',
  use: { ...base.use, baseURL: `http://127.0.0.1:${process.env.MULTIVAC_E2E_API_PORT ?? '4317'}` },
  webServer: Array.isArray(base.webServer) ? [{
    ...base.webServer[0]!,
    ...(process.platform !== 'win32' && process.env.MULTIVAC_AGY_FIXTURE_E2E === '1' ? {
      env: { AGY_FIXTURE_NODE: process.execPath, SHELL: fileURLToPath(new URL('./tests/e2e/fixtures/antigravity/login-shell', import.meta.url)) },
    } : {}),
  }] : base.webServer,
});
