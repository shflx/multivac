import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import type { AccessIdentity, Jump, MobileBridge, MobileEvent } from '@multivac/contracts';

export function readyMobilePage(bridge: MobileBridge, identity: AccessIdentity, webBuild: string) {
  if (identity.kind !== 'device') throw new Error('手机尚未连接电脑。');
  return bridge.ready({ bridge: 2, webBuild });
}

export function mobileInboxSelection({ target }: Jump) {
  return target.kind === 'reminder' ? { selected: target.notificationId, detailOpen: true } : { selected: null, detailOpen: false };
}

type NativePlugin = Omit<MobileBridge, 'listen' | 'notificationSettings' | 'background' | 'reconnect' | 'unpair'> & {
  addListener(name: 'mobile', handler: (event: MobileEvent) => void): Promise<PluginListenerHandle>;
  notificationSettings(options: Record<string, never>): Promise<void>;
  background(options: Record<string, never>): Promise<void>;
  reconnect(options: Record<string, never>): Promise<void>;
  unpair(options: Record<string, never>): Promise<void>;
};

let bridge: MobileBridge | undefined;
export function getMobileBridge(): MobileBridge | null {
  if (!Capacitor.isNativePlatform()) return null;
  if (bridge) return bridge;
  const plugin = registerPlugin<NativePlugin>('Multivac');
  bridge = {
    ready: input => plugin.ready(input),
    notificationSettings: () => plugin.notificationSettings({}),
    background: () => plugin.background({}),
    reconnect: () => plugin.reconnect({}),
    unpair: () => plugin.unpair({}),
    acknowledgeOpen: input => plugin.acknowledgeOpen(input),
    start: input => plugin.start(input),
    stop: input => plugin.stop(input),
    read: input => plugin.read(input),
    discard: input => plugin.discard(input),
    listen(handler) {
      let active = true;
      const handle = plugin.addListener('mobile', event => { if (active) handler(event); });
      void handle.catch(() => { if (active) handler({ kind: 'disconnected', reason: 'incompatible' }); });
      return () => {
        active = false;
        void handle.then(listener => listener.remove()).catch(() => undefined);
      };
    },
  };
  return bridge;
}
