import type { NotificationChannel } from '@multivac/contracts';
import type { DeviceGate, MobilePushService, Registration, Snapshot } from '../modules/mobile/ports.js';
import type { ChannelReadiness, ChannelSendContext } from '../modules/notifications/channel.js';
import { FcmNotificationAdapter, googleAuth, type FcmAuth } from '../modules/notifications/fcm/adapter.js';
import { FcmSecrets } from '../storage/fcm-secrets.js';
import type { SqliteNotificationChannelRepository } from '../storage/sqlite-notification-channel-repository.js';

interface RegistrationGate extends DeviceGate {
  /** 服务端发现登记失效，保留手机分配的版本水位。 */
  expirePush(id: string, snapshot: Snapshot): void;
}

export class FcmRegistrationError extends Error {
  constructor(readonly code: 'DEVICE_INVALID' | 'STALE_PUSH' | 'TOKEN_CONFLICT' | 'PUSH_UNAVAILABLE') { super(code); }
}

/** 设备身份和版本以 gate 为准；渠道配置、确认及队列由通知仓储管理。 */
export class FcmRegistrationService implements MobilePushService {
  readonly adapter: FcmNotificationAdapter;
  private readonly secrets: FcmSecrets;
  private readonly auth: FcmAuth | null;
  private readonly now: () => number;
  private closed = false;
  constructor(dataDir: string, private readonly gate: RegistrationGate, private readonly repository: SqliteNotificationChannelRepository,
    options: { auth?: FcmAuth; request?: typeof fetch; now?: () => number } = {}) {
    this.secrets = new FcmSecrets(dataDir);
    const account = this.secrets.account();
    this.auth = options.auth ?? (account && googleAuth(account));
    this.now = options.now ?? Date.now;
    this.adapter = new FcmNotificationAdapter({
      inspect: channel => this.inspect(channel), snapshot: id => this.closed ? null : gate.snapshot(id),
      token: (context, id, snapshot) => this.token(context, id, snapshot),
      unregistered: (id, snapshot) => this.unregistered(id, snapshot),
    }, this.auth, options.request ?? fetch, this.now);
    this.cleanup();
  }
  configured(): boolean { return !this.closed && this.auth !== null; }
  inspect(channel: NotificationChannel): ChannelReadiness | null {
    const id = channel.id.slice(4);
    const device = this.gate.snapshot(id);
    if (!device) return null;
    if (!device.active) return { state: 'waiting', diagnostic: '远程访问已暂停，请在电脑端重新开启远程访问。' };
    if (channel.deviceMuted) return { state: 'waiting', diagnostic: '这台手机已关闭推送通知。' };
    if (!this.configured()) return { state: 'waiting', diagnostic: '电脑端尚未配置可用的推送服务账号，请按 apps/mobile/README.md 放好配置文件后重启 Multivac。' };
    // 新配对设备的初始状态也是 unconfigured，只有正版本才是手机上报的结果。
    if (device.state === 'unconfigured' && device.revision > 0) {
      return { state: 'waiting', diagnostic: '手机上的 APP 不含推送配置，请安装带推送配置的版本。' };
    }
    if (device.state === 'denied') return { state: 'waiting', diagnostic: '请在手机系统设置里允许 Multivac 发送通知。' };
    if (device.state === 'ready') {
      try { if (this.secrets.read(id, device.revision)) return { state: 'ready' }; }
      catch { return { state: 'waiting', diagnostic: '电脑无法读取手机推送资料，请检查推送文件及其权限。' }; }
    }
    return { state: 'waiting', diagnostic: '正在等待手机登记，请在手机上打开 APP 并保持联网。' };
  }
  /** 同一数据目录只有一个服务进程。从去重、落盘到 CAS 均同步执行，期间不能插入另一登记或撤销。 */
  async update(input: Registration, generation: number): Promise<void> {
    const { deviceId, revision, state } = input;
    if (this.closed) throw new FcmRegistrationError('PUSH_UNAVAILABLE');
    try {
      const current = this.gate.snapshot(deviceId);
      if (!current?.active || current.generation !== generation) throw new FcmRegistrationError('DEVICE_INVALID');
      if (revision < current.revision) throw new FcmRegistrationError('STALE_PUSH');
      if (current.state === 'ready' && !this.secrets.read(deviceId, current.revision)) {
        this.gate.expirePush(deviceId, current);
        this.adapter.cancel(deviceId);
        if (revision === current.revision) throw new FcmRegistrationError('STALE_PUSH');
      }
      if (revision === current.revision) {
        if (state !== current.state || (input.state === 'ready' && this.secrets.read(deviceId, revision) !== input.token)) {
          throw new FcmRegistrationError('STALE_PUSH');
        }
        return;
      }
      const channel = this.repository.channel(`fcm:${deviceId}`);
      if (!channel || channel.type !== 'fcm') throw new FcmRegistrationError('DEVICE_INVALID');
      if (input.state === 'ready') {
        for (const other of this.repository.channels()) {
          if (other.type !== 'fcm' || other.id === channel.id) continue;
          const id = other.id.slice(4), device = this.gate.snapshot(id);
          if (device?.state === 'ready' && this.secrets.read(id, device.revision) === input.token) {
            throw new FcmRegistrationError('TOKEN_CONFLICT');
          }
        }
        this.secrets.write(deviceId, revision, input.token);
      }
      this.gate.commitPush(input, generation);
      this.adapter.cancel(deviceId);
      this.cleanup();
    } catch (error) {
      this.cleanup();
      if (error instanceof FcmRegistrationError) throw error;
      throw new FcmRegistrationError('PUSH_UNAVAILABLE');
    }
  }
  private token(context: ChannelSendContext, id: string, snapshot: Snapshot): string | null {
    const current = this.gate.snapshot(id);
    const channel = this.repository.channel(`fcm:${id}`);
    if (this.closed || !current?.active || current.generation !== snapshot.generation || current.state !== 'ready' ||
      current.revision !== snapshot.revision || !channel || channel.id !== context.channel.id || channel.type !== 'fcm' ||
      channel.version !== context.channel.version || channel.bindingGeneration !== context.channel.bindingGeneration) return null;
    if (channel.deviceMuted) return null;
    if (context.kind === 'test') {
      if (![channel.testedDeliveryId, channel.deviceTestId].some(test => test &&
        this.repository.delivery(test)?.localMessageId === context.localMessageId)) return null;
    } else if (!channel.enabled) return null;
    if (context.kind === 'notification' && (!context.notificationId || !this.repository.unacknowledged(context.notificationId))) return null;
    return this.secrets.read(id, snapshot.revision);
  }
  private unregistered(id: string, snapshot: Snapshot): void {
    const current = this.gate.snapshot(id);
    if (this.closed || !current || current.generation !== snapshot.generation || current.revision !== snapshot.revision || current.state !== 'ready') return;
    this.gate.expirePush(id, snapshot);
    this.cleanup();
  }
  private cleanup(): void {
    try {
      this.secrets.sweep((id, revision) => {
        const device = this.gate.snapshot(id);
        return device?.state === 'ready' && device.revision === revision;
      });
    } catch { /* 私有目录不可用不影响配对；下次登记或启动重试清理。 */ }
  }
  invalidate(deviceId: string): void {
    this.adapter.cancel(deviceId);
    this.cleanup();
  }
  async close(): Promise<void> {
    this.closed = true;
    this.adapter.close();
  }
}
