import { JWT } from 'google-auth-library';
import { Type } from 'typebox';
import type { FcmData, NotificationChannel, NotificationContent } from '@multivac/contracts';
import { checkSchema } from '../../validation.js';
import type { Snapshot } from '../../mobile/ports.js';
import type { ChannelReadiness, ChannelSendContext, ChannelSendResult, NotificationChannelAdapter } from '../channel.js';

export interface FcmAuth {
  projectId: string;
  accessToken(): Promise<string>;
}

export function googleAuth(account: { projectId: string; email: string; key: string }): FcmAuth {
  // 只交给 JWT 固定字段，绝不采用凭据文件中的端点、域名或代理配置。
  const jwt = new JWT({ email: account.email, key: account.key, scopes: ['https://www.googleapis.com/auth/firebase.messaging'],
    transporterOptions: { redirect: 'error', retry: false, retryConfig: { retry: 0 }, timeout: 10_000 } });
  return { projectId: account.projectId, async accessToken() {
    const { token } = await jwt.getAccessToken();
    if (!token) throw new Error('推送授权不可用。');
    return token;
  } };
}

interface Bindings {
  inspect(channel: NotificationChannel): ChannelReadiness | null;
  snapshot(id: string): Snapshot | null;
  token(context: ChannelSendContext, deviceId: string, snapshot: Snapshot): string | null;
  unregistered(deviceId: string, snapshot: Snapshot): void;
}

function payload(deviceId: string, text: string, context: ChannelSendContext): FcmData | null {
  const base = { v: '1', deviceId, eventId: context.localMessageId, expiresAt: context.expiresAt } as const;
  switch (context.kind) {
    case 'test': return { ...base, kind: 'test' };
    case 'inbox-count': return /^[1-9][0-9]*$/.test(text) ? { ...base, kind: 'inbox-count', count: text } : null;
    case 'notification': {
      if (!context.notificationId) return null;
      const data = { ...base, kind: 'reminder', notificationId: context.notificationId, text } as const;
      if (Buffer.byteLength(JSON.stringify(data)) <= 3500) return data;
      // 按 JSON 转义后的字节数计费，避免拆开代理对或低估换行、引号的长度。
      let remaining = 3500 - Buffer.byteLength(JSON.stringify({ ...data, text: '…' }));
      if (remaining < 0) return null;
      let prefix = '';
      for (const point of text) {
        remaining -= Buffer.byteLength(JSON.stringify(point)) - 2;
        if (remaining < 0) break;
        prefix += point;
      }
      return { ...data, text: prefix + '…' };
    }
  }
}

const success = Type.Object({ name: Type.String({ maxLength: 256 }) });
const unregistered = Type.Object({ error: Type.Object({ status: Type.Literal('NOT_FOUND'), details: Type.Array(Type.Unknown()) }) });
const invalidToken = Type.Object({ '@type': Type.Literal('type.googleapis.com/google.firebase.fcm.v1.FcmError'), errorCode: Type.Literal('UNREGISTERED') });
const unknown = { outcome: 'unknown', diagnostic: '推送结果未知，不会自动重发。' } as const;
const notSent = { outcome: 'not-sent', diagnostic: '推送授权或发送条件已变化，未请求发送接口。' } as const;

export class FcmNotificationAdapter implements NotificationChannelAdapter {
  readonly type = 'fcm';
  readonly capabilities = { idempotency: false, resultQuery: false } as const;
  private readonly active = new Map<string, AbortController>();
  constructor(private readonly bindings: Bindings, private readonly auth: FcmAuth | null,
    private readonly request: typeof fetch, private readonly now: () => number) {}
  readiness(channel: NotificationChannel): ChannelReadiness {
    return this.bindings.inspect(channel) ?? { state: 'invalid', diagnostic: '设备已失效。' };
  }
  format(content: NotificationContent): string {
    return 'pendingCount' in content ? String(content.pendingCount) : content.text;
  }
  cancel(id: string): void { this.active.get(id)?.abort(); }
  close(): void { for (const controller of this.active.values()) controller.abort(); }
  async send(text: string, context: ChannelSendContext): Promise<ChannelSendResult> {
    const deviceId = context.channel.id.slice(4);
    const snapshot = this.bindings.snapshot(deviceId);
    if (!this.auth || !snapshot?.active || snapshot.state !== 'ready' || context.signal.aborted) return notSent;
    const controller = new AbortController();
    this.active.set(deviceId, controller);
    const signal = AbortSignal.any([context.signal, controller.signal]);
    let submitted = false;
    try {
      const data = payload(deviceId, text, context);
      if (!data || Buffer.byteLength(JSON.stringify(data)) > 3500) return { outcome: 'rejected', diagnostic: '推送内容格式无效。' };
      const access = await this.auth.accessToken();
      if (signal.aborted) return notSent;
      const token = this.bindings.token(context, deviceId, snapshot);
      const ttl = Math.min(86400, Math.floor((Date.parse(context.expiresAt) - this.now()) / 1000));
      if (!token || !Number.isFinite(ttl) || ttl <= 0 || signal.aborted) return notSent;
      const project = `projects/${this.auth.projectId}`;
      submitted = true;
      const response = await this.request(`https://fcm.googleapis.com/v1/${project}/messages:send`, {
        method: 'POST', redirect: 'error', signal,
        headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: { token, data, android: { priority: 'HIGH', ttl: `${ttl}s` } } }),
      });
      const body: unknown = await response.json();
      if (response.ok && checkSchema(success, body) && body.name.startsWith(`${project}/messages/`) &&
        /^[A-Za-z0-9._:%-]+$/.test(body.name.slice(`${project}/messages/`.length))) {
        return { outcome: 'accepted', serverMessageId: body.name };
      }
      if (response.status === 404 && checkSchema(unregistered, body) && body.error.details.some(detail => checkSchema(invalidToken, detail))) {
        if (!signal.aborted) this.bindings.unregistered(deviceId, snapshot);
        return { outcome: 'rejected', diagnostic: '手机推送登记已失效，请重新登记。' };
      }
      if ([400, 401, 403, 404].includes(response.status)) return { outcome: 'rejected', diagnostic: '推送接口拒绝了此次发送。' };
      return unknown;
    } catch { return submitted ? unknown : notSent; }
    finally { if (this.active.get(deviceId) === controller) this.active.delete(deviceId); }
  }
}
