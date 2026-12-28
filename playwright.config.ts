import { defineConfig } from '@playwright/test';

const apiPort = process.env.MULTIVAC_E2E_API_PORT ?? '4317';
const webPort = process.env.MULTIVAC_E2E_WEB_PORT ?? '5173';
// 正式构建可由独立测试 API 同源提供，避免占用已有 Vite 入口或放宽本机门禁。
const sameOrigin = process.env.MULTIVAC_E2E_SAME_ORIGIN === '1';
const webUrl = process.env.MULTIVAC_E2E_WEB_URL ?? `http://127.0.0.1:${sameOrigin ? apiPort : webPort}`;

export default defineConfig({
  testDir: './tests/e2e',
  // 冷启动时开发服务器会在首个页面请求内按需编译模块。
  timeout: sameOrigin ? 30_000 : 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['line']],
  use: {
    baseURL: webUrl,
    browserName: 'chromium',
    viewport: { width: 1440, height: 900 },
    trace: 'retain-on-failure',
  },
  webServer: [
    {
      command: 'node scripts/e2e-server.mjs',
      // 开发服务保留浏览器的 Host，需要在测试 API 上登记同一个 Vite 端口。
      env: { MULTIVAC_MODE: sameOrigin ? 'production' : 'development', MULTIVAC_WEB_PORT: webPort },
      url: `http://127.0.0.1:${apiPort}/api/assistant/page-state`,
      reuseExistingServer: false,
      timeout: 90_000,
      // 默认会直接 SIGKILL 进程组；先发 SIGTERM，让服务脚本清理临时数据目录与工作文件根目录。
      gracefulShutdown: { signal: 'SIGTERM', timeout: 5_000 },
    },
    ...(sameOrigin ? [] : [{
      command: `npm run dev -w @multivac/web -- --host 127.0.0.1 --port ${webPort}`,
      env: { MULTIVAC_E2E_API_PORT: apiPort, MULTIVAC_WEB_PORT: webPort, MULTIVAC_MODE: 'development' },
      url: webUrl,
      reuseExistingServer: false,
      timeout: 90_000,
    }]),
  ],
});
