import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MobileManifest, type MobileChallenge, type MobileDevices, type MobileErrorCode, type MobileFinish,
  type MobileOp, type MobilePair, type MobilePush, type MobileQr, type MobileStart } from '@multivac/contracts';
import type { RemoteAccess, RemoteAccessConfig } from '../adapters/http/remote-access.js';
import type { DeviceGate, MobilePushService, Registration, Snapshot } from '../modules/mobile/ports.js';
import { checkSchema } from '../modules/validation.js';
import { mobileHmac, mobileRoot } from '../storage/mobile-epoch.js';
import type { SqliteMobileRepository } from '../storage/sqlite-mobile-repository.js';

export class MobileError extends Error {
  constructor(readonly status: number, readonly code: MobileErrorCode) { super(code); }
}

type Options = { dataDir: string; webRoot: string; now?: () => number; monotonic?: () => number };
type Pending = { start: MobileStart; generation: number; deadline: number };
type Epoch = { root: Buffer; generation: number };

export function mobileTranscript(start: MobileStart, serverNonce: string): string[] {
  return [String(start.protocol), String(start.bridge), start.op, start.instanceId, start.deviceId,
    start.origin, start.clientNonce, serverNonce];
}

export class MobileAccessService implements DeviceGate {
  private readonly now: () => number;
  private readonly monotonic: () => number;
  private readonly pending = new Map<string, Pending>();
  private readonly attempts = new Map<string, { until: number; count: number }>();
  private readonly updating = new AsyncLocalStorage<number>();
  private pairing: { deviceId: string; origin: string; generation: number; deadline: number } | null = null;
  private epoch: Epoch | null = null;
  private unavailable = false;
  private revision = 0;
  private push?: MobilePushService;
  private readonly revoked = new Set<string>();

  constructor(private readonly repository: SqliteMobileRepository, private readonly remote: RemoteAccess,
    private readonly options: Options) {
    this.now = options.now ?? Date.now;
    this.monotonic = options.monotonic ?? (() => performance.now());
    remote.attachDevices(this);
  }

  attachPush(push: MobilePushService): void {
    this.push = push;
    for (const id of this.revoked) push.invalidate(id);
    this.revoked.clear();
  }

  get configuration(): number { return this.revision; }

  pause(): void {
    this.revision++;
    this.pending.clear();
    this.pairing = null;
    this.epoch = null;
  }

  configure(config: Readonly<RemoteAccessConfig>): void {
    this.pause();
    this.unavailable = true;
    try {
      const { instanceId } = this.repository;
      const existing = this.repository.hasEpoch();
      if (existing || config.enabled) {
        const root = mobileRoot(this.options.dataDir, instanceId, !existing);
        const size = Buffer.byteLength(config.token);
        const tokenTag = config.token.trim() && size >= 32 && size <= 4096
          ? mobileHmac(root, 'mv/token/1', instanceId, config.token) : null;
        const result = this.repository.reconcile(mobileHmac(root, 'mv/root/1', instanceId), tokenTag, this.timestamp());
        for (const id of result.revoked) this.invalidate(id);
        if (config.enabled && tokenTag) this.epoch = { root, generation: result.generation };
      }
      this.unavailable = false;
    } catch {
      // 文件和库无法对账时撤销所有短票，本机入口不受影响。
      this.epoch = null;
      this.remote.revokeDevices();
    }
  }

  private timestamp(): string { return new Date(this.now()).toISOString(); }

  private enabled(): Epoch {
    if (this.unavailable) throw new MobileError(503, 'MOBILE_UNAVAILABLE');
    if (!this.epoch) throw new MobileError(403, 'REMOTE_DISABLED');
    return this.epoch;
  }

  devices(): MobileDevices {
    if (this.unavailable) throw new MobileError(503, 'MOBILE_UNAVAILABLE');
    return { enabled: !!this.epoch, items: this.repository.devices() };
  }

  snapshot(id: string): Snapshot | null {
    const device = this.repository.device(id);
    if (!device) return null;
    const { state, generation, revision, origin } = device;
    const configured = this.remote.settings().origin;
    return { state, generation, revision, active: this.epoch?.generation === generation && (!configured || origin === configured) };
  }

  active(id: string, generation: number): boolean {
    try {
      const current = this.snapshot(id);
      return !!current?.active && current.generation === generation;
    } catch { return false; }
  }

  connected(id: string, generation: number, now: number, issued: boolean): boolean {
    if (!this.active(id, generation)) return false;
    try {
      this.repository.connected(id, now, issued);
      return true;
    } catch { return false; }
  }

  expirePush(id: string, snapshot: Snapshot): void {
    this.repository.expirePush(id, snapshot, this.timestamp());
  }

  commitPush(input: Registration, generation: number): void {
    const started = this.updating.getStore();
    const device = this.snapshot(input.deviceId);
    if ((started !== undefined && started !== this.revision) || !device?.active || generation !== device.generation) {
      throw new Error('DEVICE_INVALID');
    }
    this.repository.commitPush(input, generation, this.timestamp());
  }

  private invalidate(id: string): void {
    for (const [nonce, { start }] of this.pending) if (start.deviceId === id) this.pending.delete(nonce);
    this.remote.revokeDevice(id);
    if (this.push) this.push.invalidate(id);
    else this.revoked.add(id);
  }

  revoke(id: string): void {
    if (!this.repository.revoke(id, this.timestamp())) throw new MobileError(404, 'NOT_FOUND');
    this.invalidate(id);
  }

  private pairingKey(root: Buffer, id: string, origin: string): Buffer {
    return mobileHmac(root, 'mv/device/1', this.repository.instanceId, id, origin);
  }

  qr(origin: string): MobileQr {
    if (!this.remote.settings().enabled) throw new MobileError(409, 'REMOTE_DISABLED');
    const { root, generation } = this.enabled();
    const configured = this.remote.settings().origin;
    if (configured && configured !== origin) throw new MobileError(409, 'ORIGIN_MISMATCH');
    const deviceId = randomUUID();
    this.pairing = { deviceId, origin, generation, deadline: this.monotonic() + 120_000 };
    return { instanceId: this.repository.instanceId, deviceId, origin, protocol: 1,
      key: this.pairingKey(root, deviceId, origin).toString('base64url'), expiresAt: new Date(this.now() + 120_000).toISOString() };
  }

  checkPair(id: string, origin: string): number {
    const { generation } = this.enabled();
    if (this.repository.known(id)) throw new MobileError(409, 'PAIR_USED');
    const qr = this.pairing;
    if (!qr || id !== qr.deviceId || qr.generation !== generation || this.monotonic() >= qr.deadline) {
      throw new MobileError(410, 'PAIR_EXPIRED');
    }
    if (origin !== qr.origin) throw new MobileError(403, 'ACCESS_DENIED');
    return qr.deadline;
  }

  private key(start: MobileStart, epoch: Epoch): Buffer {
    const key = this.pairingKey(epoch.root, start.deviceId, start.origin);
    if (start.op === 'pair') {
      this.checkPair(start.deviceId, start.origin);
      return key;
    }
    const device = this.repository.device(start.deviceId);
    if (!device || device.origin !== start.origin || device.generation !== epoch.generation) throw new MobileError(401, 'DEVICE_INVALID');
    return mobileHmac(key, 'mv/active/1', device.pairNonce);
  }

  private compatible(start: MobileStart): string {
    if (start.protocol > 1) throw new MobileError(426, 'UPDATE_SERVER');
    if (start.op !== 'pair' && start.op !== 'session') return '';
    if (start.bridge < 2) throw new MobileError(426, 'UPDATE_APP');
    let manifest: unknown;
    try { manifest = JSON.parse(readFileSync(join(this.options.webRoot, 'mobile-manifest.json'), 'utf8')); }
    catch { throw new MobileError(503, 'WEB_UNAVAILABLE'); }
    if (!checkSchema(MobileManifest, manifest)) throw new MobileError(503, 'WEB_UNAVAILABLE');
    if (manifest.protocol > 1) throw new MobileError(426, 'UPDATE_SERVER');
    if (start.bridge < manifest.minBridge) throw new MobileError(426, 'UPDATE_APP');
    if (start.bridge > manifest.maxBridge) throw new MobileError(426, 'UPDATE_SERVER');
    return manifest.webBuild;
  }

  private limit(address: string, now: number): void {
    for (const [id, bucket] of this.attempts) if (bucket.until <= now) this.attempts.delete(id);
    for (const id of ['', address]) {
      const bucket = this.attempts.get(id) ?? { until: now + 60_000, count: 0 };
      if (++bucket.count > (id ? 30 : 300)) throw new MobileError(429, 'LOGIN_RATE_LIMITED');
      this.attempts.set(id, bucket);
    }
  }

  challenge(start: MobileStart, address: string): MobileChallenge {
    const epoch = this.enabled(), now = this.monotonic();
    this.limit(address, now);
    if (this.repository.instanceId !== start.instanceId) throw new MobileError(409, 'INSTANCE_MISMATCH');
    let count = 0;
    for (const [nonce, pending] of this.pending) {
      if (pending.deadline <= now) this.pending.delete(nonce);
      else if (pending.start.deviceId === start.deviceId) count++;
    }
    if (count >= 4 || this.pending.size >= 256) throw new MobileError(429, 'LOGIN_RATE_LIMITED');
    const key = this.key(start, epoch);
    this.compatible(start);
    const serverNonce = randomBytes(32).toString('base64url');
    const deadline = start.op === 'pair' ? Math.min(now + 30_000, this.pairing!.deadline) : now + 30_000;
    this.pending.set(serverNonce, { start, generation: epoch.generation, deadline });
    return { serverNonce, serverProof: mobileHmac(key, 'mv/server/1', ...mobileTranscript(start, serverNonce)).toString('base64url') };
  }

  private verify(op: MobileOp, origin: string, proof: MobileFinish, ...args: string[]) {
    const pending = this.pending.get(proof.serverNonce);
    this.pending.delete(proof.serverNonce);
    const epoch = this.enabled();
    if (!pending || pending.generation !== epoch.generation || this.monotonic() >= pending.deadline) throw new MobileError(410, 'CHALLENGE_EXPIRED');
    const { start } = pending;
    if (op !== start.op || origin !== start.origin) throw new MobileError(401, 'BAD_PROOF');
    const expected = mobileHmac(this.key(start, epoch), 'mv/client/1', ...mobileTranscript(start, proof.serverNonce), ...args);
    if (!timingSafeEqual(expected, Buffer.from(proof.clientProof, 'base64url'))) throw new MobileError(401, 'BAD_PROOF');
    return { start, generation: epoch.generation, webBuild: this.compatible(start) };
  }

  pair(origin: string, proof: MobilePair): void {
    const { start, generation } = this.verify('pair', origin, proof, proof.name);
    this.repository.pair(start, proof.name, generation, this.timestamp());
    this.pairing = null;
  }

  session(origin: string, proof: MobileFinish) {
    const { start, generation, webBuild } = this.verify('session', origin, proof);
    return { deviceId: start.deviceId, generation, webBuild, pushConfigured: this.push?.configured() ?? false };
  }

  unpair(origin: string, proof: MobileFinish): void {
    this.revoke(this.verify('unpair', origin, proof).start.deviceId);
  }

  async register(origin: string, proof: MobilePush): Promise<void> {
    const { revision, state } = proof;
    const { start: { deviceId }, generation } = this.verify('push', origin, proof, String(revision), state, state === 'ready' ? proof.token : '');
    const input: Registration = state === 'ready' ? { deviceId, revision, state, token: proof.token } : { deviceId, revision, state };
    const push = this.push;
    if (!push) throw new MobileError(503, 'PUSH_UNAVAILABLE');
    try {
      await this.updating.run(this.revision, () => push.update(input, generation));
      if (!this.snapshot(deviceId)?.active) throw new Error('DEVICE_INVALID');
    } catch (error) {
      const code = error instanceof Error ? ('code' in error ? error.code : error.message) : null;
      if (code === 'STALE_PUSH' || code === 'TOKEN_CONFLICT') throw new MobileError(409, code);
      if (code === 'DEVICE_INVALID') throw new MobileError(401, code);
      throw new MobileError(503, 'PUSH_UNAVAILABLE');
    }
  }
}
