import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { mobileRoot } from '../../server/dist/storage/mobile-epoch.js';
import { MobileAccessService } from '../../server/dist/application/mobile-access-service.js';
import { SqliteAssistantStore } from '../../server/dist/storage/sqlite-assistant-store.js';
import { pairDevice } from './device-client.mjs';

// 独立脚本不监听网络；用真实仓储、设备服务和签票入口，HTTP 同源检查仍由 RemoteAccess 执行。
export function attachMobile(auth, origin, now = Date.now) {
  const base = fileURLToPath(new URL('../../../.local/tmp/', import.meta.url));
  mkdirSync(base, { recursive: true });
  const dataDir = mkdtempSync(join(base, 'device-'));
  const store = new SqliteAssistantStore(':memory:');
  const mobile = new MobileAccessService(store.mobile(randomBytes(12).toString('hex')), auth, {
    loadRoot: (id, create) => mobileRoot(dataDir, id, create), webRoot: fileURLToPath(new URL('../dist/', import.meta.url)), now, monotonic: now,
  });
  return {
    mobile,
    pair: () => pairDevice(mobile.qr(origin), (action, input) => {
      if (action === 'challenge') return mobile.challenge(input, '192.0.2.10');
      if (action === 'pair') return mobile.pair(origin, input);
      const { deviceId, generation } = mobile.session(origin, input);
      return auth.issueDevice({ method: 'POST', headers: { host: new URL(origin).host, origin } }, deviceId, generation);
    }),
    close() { auth.close(); store.close(); rmSync(dataDir, { recursive: true, force: true }); },
  };
}
