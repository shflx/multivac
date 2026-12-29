import { test as base, expect, type Page } from '@playwright/test';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

type Instance = {
  local: string; remote: string;
  connect(page: Page, width?: number): Promise<void>;
  ticket(page: Page): Promise<void>;
  remoteEnabled(enabled: boolean): void;
  restart(rotate: boolean): Promise<void>;
};

// Chromium 只把测试地址的 TCP 连接送往回环，Host、Origin、Cookie 和 SSE 走实际服务。
export const test = base.extend<{ instance: Instance }>({
  launchOptions: { args: ['--no-proxy-server', '--host-resolver-rules=MAP 100.64.0.8 127.0.0.1'] },
  instance: async ({}, use) => {
    // 只在运行设备用例时加载构建，避免影响其他用例的收集。
    const { createMultivacApplication } = await import('../../server/dist/bootstrap/application.js');
    const { pairHttp } = await import('./device-client.mjs');
    const dir = join(process.cwd(), '.local/tmp');
    await mkdir(dir, { recursive: true });
    const root = await mkdtemp(join(dir, 'device-ui-'));
    await mkdir(join(root, 'data'));
    const env = {
      MULTIVAC_DATA_DIR: join(root, 'data'), MULTIVAC_WORK_ROOT: join(root, 'work'), MULTIVAC_TRASH_DIR: join(root, 'trash'),
      MULTIVAC_FAKE_ASSISTANT: '1', MULTIVAC_E2E_CONTROL: '1', MULTIVAC_FAKE_PROMPT_DELAY_MS: '650',
      MULTIVAC_REMOTE_ENABLED: '1', MULTIVAC_REMOTE_TOKEN: randomBytes(32).toString('hex'),
    };
    let app = createMultivacApplication(env);
    const shutdown = async () => {
      await new Promise<void>(resolve => { app.server.close(() => resolve()); app.server.closeAllConnections(); });
      await app.close();
    };
    const logs: string[] = [];
    const credentials = [env.MULTIVAC_REMOTE_TOKEN];
    try {
      await app.ready;
      app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
      const address = app.server.address();
      if (!address || typeof address === 'string') throw new Error('未监听回环端口');
      const { port } = address;
      const local = `http://127.0.0.1:${port}`, remote = `http://100.64.0.8:${port}`;
      let phone: Awaited<ReturnType<typeof pairHttp>> | undefined;
      async function ticket(page: Page) {
        phone ??= await pairHttp(port, (key: string) => credentials.push(key));
        const { cookie } = await phone.session();
        expect(cookie.includes('HttpOnly') && cookie.includes('SameSite=Strict')).toBe(true);
        const [name, value] = cookie.split(';')[0].split('=');
        credentials.push(value);
        await page.context().addCookies([{ name, value, url: remote, httpOnly: true, sameSite: 'Strict' }]);
      }
      async function connect(page: Page, width = 390) {
        page.on('console', message => logs.push(message.text()));
        page.on('pageerror', error => logs.push(error.message));
        await page.setViewportSize({ width, height: 844 });
        await ticket(page);
        await page.exposeFunction('renewDeviceTicket', () => ticket(page));
        await page.addInitScript(() => {
          const handlers = new Map<string, (event: unknown) => void>();
          let seq = 0;
          window.addEventListener('native-event', event => {
            for (const handle of handlers.values()) handle((event as CustomEvent).detail);
          });
          const methods = ['start', 'stop', 'read', 'discard', 'ready', 'reconnect', 'acknowledgeOpen', 'background', 'removeListener', 'unpair'].map(name => ({ name, rtype: 'promise' }));
          methods.push({ name: 'addListener', rtype: 'callback' });
          Object.assign(window, { androidBridge: {}, Capacitor: {
            PluginHeaders: [{ name: 'Multivac', methods }],
            nativeCallback(_: string, name: string, options: unknown, handler: (event: unknown) => void) {
              if (name !== 'addListener') throw new Error(name);
              const id = String(++seq); handlers.set(id, handler); return id;
            },
            async nativePromise(_: string, name: string, options: { bridge: number; callbackId: string; eventId: string }) {
              if (name === 'acknowledgeOpen' || name === 'background') {
                window.dispatchEvent(new CustomEvent('native-call', { detail: { name, eventId: options.eventId } }));
              }
              if (name === 'start') throw Object.assign(new Error('DENIED'), { code: 'DENIED' });
              if (name === 'ready') {
                if (options.bridge !== 2) throw new Error('INCOMPATIBLE');
                return { scope: 'phone', push: 'unconfigured', pending: null };
              }
              if (name === 'removeListener') handlers.delete(options.callbackId);
              // 原生确认框由测试控制取消或失败；两者均不得清掉配对或草稿。
              if (name === 'unpair') {
                const code = await new Promise<string>(resolve => window.addEventListener('native-unpair-result', event => {
                  resolve((event as CustomEvent<string>).detail);
                }, { once: true }));
                throw Object.assign(new Error(code), { code });
              }
              if (name === 'reconnect') {
                await Reflect.get(window, 'renewDeviceTicket')();
                for (const handle of handlers.values()) handle({ kind: 'connected' });
              }
            },
          } });
        });
        await page.goto(remote);
        await expect(page.getByLabel('发送消息给 Multivac')).toBeEditable();
        await expect(page.locator('.device-strip')).toHaveCount(0);
      }
      await use({ local, remote, connect, ticket,
        remoteEnabled(enabled) { app.remoteAccess.configure({ ...app.remoteAccess.settings(), enabled }); },
        async restart(rotate) {
          await shutdown();
          if (rotate) { env.MULTIVAC_REMOTE_TOKEN = randomBytes(32).toString('hex'); credentials.push(env.MULTIVAC_REMOTE_TOKEN); }
          app = createMultivacApplication(env); await app.ready;
          app.server.listen(port, '127.0.0.1'); await once(app.server, 'listening');
        },
      });
    } finally {
      await shutdown(); await rm(root, { recursive: true, force: true });
      expect(logs.some(line => credentials.some(secret => line.includes(secret))), '控制台不得出现配对密钥、访问凭据或短票').toBe(false);
    }
  },
});
