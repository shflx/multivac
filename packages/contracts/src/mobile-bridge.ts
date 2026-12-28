export type MobileFailure = 'network' | 'disabled' | 'invalid' | 'incompatible';
export type MobileBridgeError = 'DENIED' | 'SETTINGS' | 'BUSY' | 'INTERRUPTED' | 'UNSUPPORTED' | 'INVALID' | 'OFFLINE' | 'INCOMPATIBLE';
export type Jump = { eventId: string; target: { kind: 'reminder'; notificationId: string } | { kind: 'inbox' } };
export type MobileEvent =
  | { kind: 'open'; jump: Jump }
  | { kind: 'connected' }
  | { kind: 'disconnected'; reason: MobileFailure }
  | { kind: 'interrupted' | 'limit'; run: string };

export interface MobileBridge {
  ready(x: { bridge: 1; webBuild: string }): Promise<{
    scope: string; pending: Jump | null; push: 'unconfigured' | 'denied' | 'registered' | 'waiting';
  }>;
  listen(handler: (event: MobileEvent) => void): () => void;
  acknowledgeOpen(x: { eventId: string }): Promise<void>;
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
