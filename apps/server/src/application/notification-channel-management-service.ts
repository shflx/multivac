import type { DevicePushCommand, DevicePushSettings, NotificationChannel, NotificationChannelOperation } from '@multivac/contracts';
import type { FcmRegistrationService } from './fcm-registration-service.js';
import type { NotificationChannelRepository } from '../modules/notifications/repository.js';
import { WechatBindingService, WECHAT_CHANNEL_ID } from './wechat-binding-service.js';
import { TaskServiceError } from '../modules/tasks/task-error.js';

/** 渠道管理只供本机；设备入口只允许查询、静音和自测，不授予启用或确认渠道的权限。 */
export class NotificationChannelManagementService {
  private readonly active = new Set<Promise<NotificationChannelOperation>>();
  constructor(private readonly repository: NotificationChannelRepository, private readonly wechat: WechatBindingService,
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly mobile?: Pick<FcmRegistrationService, 'inspect' | 'configured'>) {}
  private visible(channel: NotificationChannel): NotificationChannel | null {
    if (channel.type !== 'fcm') return channel;
    const status = this.mobile?.inspect(channel);
    if (!status) return null;
    return { ...channel, readiness: status.state, diagnostic: status.state === 'ready' ? null : status.diagnostic };
  }
  private requireChannel(id: string): NotificationChannel {
    const stored = this.repository.channel(id);
    const channel = stored && this.visible(stored);
    if (!channel) throw new TaskServiceError('NOT_FOUND', '通知渠道不存在。');
    return channel;
  }
  devicePush(deviceId: string, command?: DevicePushCommand): DevicePushSettings {
    const id = `fcm:${deviceId}`, now = this.now();
    let channel = this.requireChannel(id);
    if (command && 'enabled' in command) channel = this.repository.setDeviceMuted(id, !command.enabled, now);
    const enabled = !channel.deviceMuted;
    const result = (status: DevicePushSettings['status']) => ({ enabled, channelEnabled: channel.enabled, status });
    if (!this.mobile?.configured()) return result('unconfigured');
    if (!enabled || this.mobile.inspect(channel)?.state !== 'ready') return result('waiting');
    if (!command || !('test' in command)) return result('ready');
    const last = channel.deviceTestId && this.repository.delivery(channel.deviceTestId);
    if (last && Date.parse(now) - Date.parse(last.createdAt) < 60_000) return result('limited');
    this.repository.createTest(id, channel.version, now, 'device');
    return result('queued');
  }
  list() { return { items: this.repository.channels().map(channel => this.visible(channel)).filter(channel => channel !== null) }; }
  records(id: string, offset: number, limit: number) {
    this.requireChannel(id);
    return this.repository.deliveries(id, offset, limit);
  }
  setEnabled(id: string, input: { commandId: string; version: number; enabled: boolean }) {
    const channel = this.requireChannel(id);
    return this.repository.command(input.commandId, JSON.stringify(['enabled', id, input]), () => {
      if (channel.type === 'fcm') this.repository.setReadiness(id, channel.readiness, channel.diagnostic);
      return this.repository.setEnabled(id, input.version, input.enabled, this.now());
    });
  }
  test(id: string, input: { commandId: string; version: number }) {
    this.requireChannel(id);
    return this.repository.command(input.commandId, JSON.stringify(['test', id, input]),
      () => this.repository.createTest(id, input.version, this.now()));
  }
  confirm(id: string, input: { commandId: string; version: number; deliveryId: string; received: true }) {
    this.requireChannel(id);
    return this.repository.command(input.commandId, JSON.stringify(['confirm', id, input]),
      () => this.repository.confirmTest(id, input.version, input.deliveryId, this.now()));
  }
  operation(id: string) { return this.repository.operation(id); }
  private requireWechat(id: string): void {
    if (id !== WECHAT_CHANNEL_ID) throw new TaskServiceError('NOT_FOUND', '此渠道没有微信绑定流程。');
  }
  wechatStatus(id: string) { this.requireWechat(id); return this.wechat.status(); }
  qrContent(id: string) { this.requireWechat(id); return this.wechat.qrContent(); }
  manageWechat(id: string, action: 'bind' | 'unbind' | 'verify', input: { commandId: string; version: number; code?: string }): Promise<NotificationChannelOperation> {
    const work = this.performWechat(id, action, input);
    this.active.add(work);
    return work.finally(() => this.active.delete(work));
  }
  get hasActivity(): boolean { return this.active.size > 0; }
  async close(): Promise<void> { await Promise.allSettled([...this.active]); }
  private async performWechat(id: string, action: 'bind' | 'unbind' | 'verify', input: { commandId: string; version: number; code?: string }): Promise<NotificationChannelOperation> {
    this.requireWechat(id);
    // 不把验证码写入命令指纹或业务库。同命令只执行一次，不重复发送验证码。
    if (!this.repository.beginOperation(input.commandId, JSON.stringify([action, id, input.version]))) return this.repository.operation(input.commandId);
    try {
      this.repository.requireVersion(id, input.version);
      if (action === 'bind') await this.wechat.begin(input.version);
      else if (action === 'unbind') await this.wechat.unbind(input.version);
      else this.wechat.verify(input.version, input.code ?? '');
      this.repository.finishOperation(input.commandId, 'done');
    } catch (error) { this.repository.finishOperation(input.commandId, 'unknown'); throw error; }
    return this.repository.operation(input.commandId);
  }
}
