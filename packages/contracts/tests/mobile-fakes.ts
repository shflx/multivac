import type { MobileBridge, MobileEvent } from '../src/mobile-bridge.js';
import type { DeviceGate, MobilePushService, Registration, Snapshot } from '../../../apps/server/src/modules/mobile/ports.js';

/** 并行开发用内存替身，仅从测试目录引用。 */
export class FakeDeviceGate implements DeviceGate {
  readonly devices = new Map<string, Snapshot>();

  snapshot(id: string) {
    return this.devices.get(id) ?? null;
  }

  commitPush({ deviceId, revision, state }: Registration, generation: number) {
    const device = this.snapshot(deviceId);
    if (!device?.active || generation !== device.generation) throw new Error('DEVICE_INVALID');
    if (revision <= device.revision) throw new Error('STALE_PUSH');
    this.devices.set(deviceId, { ...device, revision, state });
  }
}

export function fakeMobilePush(gate: DeviceGate): MobilePushService {
  return {
    adapter: {
      type: 'fcm', capabilities: { idempotency: false, resultQuery: false },
      readiness: () => ({ state: 'ready' }), format: JSON.stringify,
      send: async () => ({ outcome: 'not-sent', diagnostic: '测试替身不外发' }),
    },
    configured: () => true,
    update: async (input, generation) => gate.commitPush(input, generation),
    invalidate() {},
    async close() {},
  };
}

export function fakeMobileBridge(scope: string, overrides: Partial<MobileBridge> = {}) {
  const listeners = new Set<(event: MobileEvent) => void>();
  const unsupported = async (): Promise<never> => { throw new Error('UNSUPPORTED'); };
  const bridge: MobileBridge = {
    ready: async () => ({ scope, pending: null, push: 'unconfigured' }),
    listen(handler) {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
    async notificationSettings() {}, async background() {}, async acknowledgeOpen() {}, async reconnect() {}, async unpair() {},
    start: unsupported, stop: unsupported, read: unsupported, discard: unsupported,
    ...overrides,
  };
  return { bridge, emit(event: MobileEvent) { for (const listener of listeners) listener(event); } };
}
