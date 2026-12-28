import type { MobileManifest, MobilePush } from '@multivac/contracts';
import type { NotificationChannelAdapter } from '../notifications/channel.js';

export type Manifest = MobileManifest;
type WithoutProof<T> = T extends MobilePush ? Omit<T, 'serverNonce' | 'clientProof'> : never;
export type Registration = WithoutProof<MobilePush> & { deviceId: string };
export type Snapshot = { revision: number; state: Registration['state']; generation: number; active: boolean };

export interface DeviceGate {
  /** 已撤销返回 null，远程暂停时保留快照但 active 为 false。 */
  snapshot(id: string): Snapshot | null;
  commitPush(input: Registration, generation: number): void;
}

export interface MobilePushService {
  adapter: NotificationChannelAdapter;
  configured(): boolean;
  update(input: Registration, generation: number): Promise<void>;
  invalidate(deviceId: string): void;
  close(): Promise<void>;
}
