import assert from 'node:assert/strict';
import test from 'node:test';
import type { MobileDevice, NotificationChannel, NotificationDelivery } from '@multivac/contracts';
import { canConfirmPush, deviceChannels, getDevices, requestPairingQr, revokeDevice } from '../src/features/notifications/mobile-devices.js';
import { confirmNotificationTest, sendNotificationTest, setNotificationEnabled } from '../src/data/notification-channels-api.js';

const origin = 'http://100.64.0.1:8080';
const now = '2026-04-02T12:00:00.000Z';
const deviceId = '01234567-89ab-4def-8012-3456789abcde';
const device: MobileDevice = { deviceId, name: '我的手机', pairedAt: now, lastConnectedAt: null, channelId: `fcm:${deviceId}` };
const channel: NotificationChannel = {
  id: device.channelId, type: 'fcm', enabled: false, version: 3, bindingGeneration: 2, scope: 'notification',
  readiness: 'ready', diagnostic: null, testedDeliveryId: 'latest', receivedConfirmedAt: null,
};
const delivery: NotificationDelivery = {
  id: 'latest', channelId: channel.id, notificationId: null, kind: 'test', state: 'accepted', configVersion: 3,
  bindingGeneration: 2, localMessageId: 'multivac:42', serverMessageId: null, attempts: 1, createdAt: now,
  expiresAt: '2026-04-03T12:00:00.000Z', nextAttemptAt: now, startedAt: now, completedAt: now, diagnostic: null,
};

test('本机只提交规范地址，配对码只接受带有效截止时间的 PNG', async t => {
  const signal = new AbortController().signal;
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  let response = new Response('png', { headers: { 'content-type': 'image/png', 'x-pair-expires-at': expiresAt } });
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/mobile/pairing-qr');
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.body, JSON.stringify({ origin }));
    assert.equal(init.signal, signal);
    return response;
  });
  for (const address of [`${origin}/`, `${origin}?x`, 'http://localhost', 'http://100.128.0.1']) {
    await assert.rejects(requestPairingQr(address, signal), /规范/);
  }
  const qr = await requestPairingQr(origin, signal);
  assert.equal(qr.image.type, 'image/png');
  assert.equal(qr.expiresAt, expiresAt);
  response = Response.json({ ok: true }, { headers: { 'x-pair-expires-at': expiresAt } });
  await assert.rejects(requestPairingQr(origin, signal), /生成配对码失败/);
  response = new Response('png', { headers: { 'content-type': 'image/png' } });
  await assert.rejects(requestPairingQr(origin, signal), /生成配对码失败/);
  response = new Response('png', { headers: { 'content-type': 'image/png', 'x-pair-expires-at': new Date(0).toISOString() } });
  await assert.rejects(requestPairingQr(origin, signal), /过期/);
});

test('关闭远程访问仍可列出和撤销指定手机；列表拒绝契约以外字段', async t => {
  let items = [device];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/mobile/devices') return Response.json({ enabled: false, items });
    assert.equal(url, `/api/mobile/devices/${deviceId}/revoke`);
    assert.equal(init.method, 'POST');
    assert.equal(init.body, '{}');
    items = [];
    return Response.json({ ok: true });
  });
  assert.deepEqual(await getDevices(), { enabled: false, items: [device] });
  await revokeDevice(device);
  assert.deepEqual((await getDevices()).items, []);
  items = [Object.assign({}, device, { extra: 'unexpected' })];
  await assert.rejects(getDevices(), /契约/);
});

test('同名设备按渠道独立展示诊断；撤销后残留渠道、微信渠道均不混入', () => {
  const otherId = '11234567-89ab-4def-8012-3456789abcde';
  const other = { ...device, deviceId: otherId, channelId: `fcm:${otherId}` };
  const waiting: NotificationChannel = { ...channel, id: other.channelId, readiness: 'waiting', diagnostic: '请在手机上允许通知。' };
  const channels = [waiting, channel, { ...channel, type: 'wechat', id: 'wechat' }];
  assert.deepEqual(deviceChannels([device, other], channels), [{ device, channel }, { device: other, channel: waiting }]);
  assert.deepEqual(deviceChannels([other], channels), [{ device: other, channel: waiting }]);
  assert.deepEqual(deviceChannels([device], []), [{ device, channel: undefined }]);
});

test('本人确认只接受当前设备、绑定、版本下未过期的最新 accepted 测试', () => {
  const time = Date.parse(now);
  assert.ok(canConfirmPush(channel, delivery, time));
  const invalid: Partial<NotificationDelivery>[] = [
    { id: 'old' }, { channelId: 'other' }, { kind: 'notification' }, { state: 'sending' }, { state: 'unknown' },
    { bindingGeneration: 1 }, { configVersion: 2 }, { expiresAt: now },
  ];
  for (const patch of invalid) assert.equal(canConfirmPush(channel, { ...delivery, ...patch }, time), false);
  assert.equal(canConfirmPush({ ...channel, readiness: 'waiting' }, delivery, time), false);
  assert.equal(canConfirmPush({ ...channel, receivedConfirmedAt: now }, delivery, time), false);
});

test('同一设备通过通用命令测试、确认、启用、暂停，暂停后旧编号不可再确认', async t => {
  const confirmed = { ...channel, receivedConfirmedAt: now };
  const enabled = { ...confirmed, enabled: true, version: 4 };
  const paused = { ...channel, testedDeliveryId: null, version: 5 };
  const commands: [string, unknown, unknown][] = [
    ['test', { version: 3, commandId: 'a' }, delivery],
    ['confirm-test', { version: 3, commandId: 'b', deliveryId: delivery.id, received: true }, confirmed],
    ['enabled', { version: 3, commandId: 'c', enabled: true }, enabled],
    ['enabled', { version: 4, commandId: 'd', enabled: false }, paused],
  ];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const [action, body, result] = commands.shift()!;
    assert.equal(url, `/api/notification-channels/fcm%3A${deviceId}/${action}`);
    assert.equal(init.method, 'POST');
    assert.deepEqual(JSON.parse(String(init.body)), body);
    return Response.json(result);
  });
  const sent = await sendNotificationTest(channel.id, { version: 3, commandId: 'a' });
  assert.equal(sent.localMessageId, delivery.localMessageId);
  const ready = await confirmNotificationTest(channel.id, { version: 3, commandId: 'b', deliveryId: sent.id, received: true });
  const on = await setNotificationEnabled(channel.id, { version: ready.version, commandId: 'c', enabled: true });
  const off = await setNotificationEnabled(channel.id, { version: on.version, commandId: 'd', enabled: false });
  assert.equal(canConfirmPush(off, sent, Date.parse(now)), false);
});
