import { MobileDevices, MobileOk, MobileOrigin, MobileTime, type MobileDevice, type NotificationChannel, type NotificationDelivery } from '@multivac/contracts';
import { Check } from 'typebox/value';
import { fetchJson } from '../../data/assistant-api.js';

const post = (body: unknown): RequestInit => ({
  method: 'POST', redirect: 'error', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

export const getDevices = () => fetchJson('/api/mobile/devices', { redirect: 'error' }, MobileDevices);
export const revokeDevice = (device: MobileDevice) => fetchJson(`/api/mobile/devices/${encodeURIComponent(device.deviceId)}/revoke`, post({}), MobileOk);

export async function requestPairingQr(origin: string, signal: AbortSignal) {
  if (!Check(MobileOrigin, origin)) throw new Error('请输入规范的 Tailscale HTTP 地址，不含路径或末尾斜线。端口为 80 时省略端口。');
  const response = await fetch('/api/mobile/pairing-qr', { ...post({ origin }), signal });
  if (response.status === 409) throw new Error('请核对本机远程访问地址和 API 端口。');
  const expiresAt = response.headers.get('x-pair-expires-at');
  if (!response.ok || response.headers.get('content-type') !== 'image/png' || !Check(MobileTime, expiresAt)) {
    throw new Error('生成配对码失败，请检查远程访问是否开启。');
  }
  const image = await response.blob();
  if (Date.parse(expiresAt) <= Date.now()) throw new Error('配对码已过期，请重新生成。');
  return { image, expiresAt };
}

export function deviceChannels(devices: MobileDevice[], channels: NotificationChannel[]) {
  const byId = new Map(channels.filter(channel => channel.type === 'fcm').map(channel => [channel.id, channel]));
  return devices.map(device => ({ device, channel: byId.get(device.channelId) }));
}

export function canConfirmPush(channel: NotificationChannel, test: NotificationDelivery, now: number) {
  return channel.readiness === 'ready' && !channel.enabled && !channel.receivedConfirmedAt &&
    test.channelId === channel.id && test.kind === 'test' && test.id === channel.testedDeliveryId &&
    test.bindingGeneration === channel.bindingGeneration && test.configVersion === channel.version &&
    test.state === 'accepted' && Date.parse(test.expiresAt) > now;
}
