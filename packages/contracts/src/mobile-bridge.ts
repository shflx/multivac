import { Type } from 'typebox';

export type MobileFailure = 'network' | 'disabled' | 'invalid' | 'incompatible';
export type MobileBridgeError = 'DENIED' | 'SETTINGS' | 'BUSY' | 'INTERRUPTED' | 'UNSUPPORTED' | 'INVALID' | 'OFFLINE' | 'INCOMPATIBLE';
export type Jump = { eventId: string; target: { kind: 'reminder'; notificationId: string } | { kind: 'inbox' } };
export const MobileReadySchema = Type.Object({
  bridge: Type.Literal(2), webBuild: Type.String(),
}, { additionalProperties: false });
export const DevicePushCommandSchema = Type.Union([
  Type.Object({ enabled: Type.Boolean() }, { additionalProperties: false }),
  Type.Object({ test: Type.Literal(true) }, { additionalProperties: false }),
]);
export type DevicePushCommand = Type.Static<typeof DevicePushCommandSchema>;
export const DevicePushSettingsSchema = Type.Object({
  enabled: Type.Boolean(), channelEnabled: Type.Boolean(),
  status: Type.Union([Type.Literal('unconfigured'), Type.Literal('waiting'), Type.Literal('ready'), Type.Literal('limited'), Type.Literal('queued')]),
}, { additionalProperties: false });
export type DevicePushSettings = Type.Static<typeof DevicePushSettingsSchema>;
export type DeviceBack = { kind: 'back' };
export type MobileEvent =
  | { kind: 'push'; status: Awaited<ReturnType<MobileBridge['ready']>>['push'] }
  | DeviceBack
  | { kind: 'open'; jump: Jump }
  | { kind: 'connected' }
  | { kind: 'disconnected'; reason: MobileFailure }
  | { kind: 'interrupted' | 'limit'; run: string };

export interface MobileBridge {
  ready(x: Type.Static<typeof MobileReadySchema>): Promise<{
    scope: string; pending: Jump | null; push: 'unconfigured' | 'denied' | 'registered' | 'waiting';
  }>;
  listen(handler: (event: MobileEvent) => void): () => void;
  acknowledgeOpen(x: { eventId: string }): Promise<void>;
  notificationSettings(): Promise<void>;
  background(): Promise<void>;
  reconnect(): Promise<void>;
  unpair(): Promise<void>;
  start(x: { run: string; maxSeconds: number }): Promise<void>;
  stop(x: { run: string }): Promise<{ bytes: number }>;
  read(x: { run: string; offset: number }): Promise<{ base64: string; eof: boolean }>;
  discard(x: { run: string }): Promise<void>;
}

export interface LocalMobileBridge extends MobileBridge {
  scan(): Promise<void>;
}

export type FcmData = { v: '1'; deviceId: string; eventId: string; expiresAt: string } & (
  | { kind: 'reminder'; notificationId: string; text: string }
  | { kind: 'inbox-count'; count: string }
  | { kind: 'test' }
);
