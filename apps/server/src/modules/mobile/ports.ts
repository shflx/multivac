import type { MobileDevice, MobileManifest, MobilePush, MobileStart } from '@multivac/contracts';
import type { NotificationChannelAdapter } from '../notifications/channel.js';

export type Manifest = MobileManifest;
type WithoutProof<T> = T extends MobilePush ? Omit<T, 'serverNonce' | 'clientProof'> : never;
export type Registration = WithoutProof<MobilePush> & { deviceId: string };
export type Snapshot = { revision: number; state: Registration['state']; generation: number; active: boolean };

export interface MobileRepository {
  readonly instanceId: string;
  hasEpoch(): boolean;
  reconcile(rootTag: Buffer, tokenTag: Buffer | null, now: string): { generation: number; revoked: string[] };
  devices(): MobileDevice[];
  known(id: string): boolean;
  device(id: string): (Omit<Snapshot, 'active'> & { origin: string; pairNonce: string }) | null;
  pair(start: MobileStart, name: string, generation: number, now: string): void;
  connected(id: string, now: number, issued: boolean): void;
  revoke(id: string, now: string): boolean;
  expirePush(id: string, snapshot: Snapshot, now: string): void;
  commitPush(input: Registration, generation: number, now: string): void;
}

/** 设备推送的私密资料不进入渠道记录或业务回执。 */
export interface FcmSecretStore {
  account(): { projectId: string; email: string; key: string } | null;
  read(id: string, revision: number): string | null;
  write(id: string, revision: number, token: string): void;
  sweep(keep: (id: string, revision: number) => boolean): void;
}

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
