import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { FakeDeviceGate } from '../../../packages/contracts/tests/mobile-fakes.js';
import { wechatFixture } from './fixtures/notification-channels.mjs';
import { assertPrivateFile } from './fixtures/test-environment.js';
import { FcmSecrets } from '../src/storage/fcm-secrets.js';
import { FcmRegistrationService } from '../src/application/fcm-registration-service.js';
import { NotificationChannelManagementService } from '../src/application/notification-channel-management-service.js';
import { NotificationDeliveryService } from '../src/application/notification-delivery-service.js';
import { WECHAT_CHANNEL_ID } from '../src/application/wechat-binding-service.js';
import { WechatNotificationAdapter } from '../src/modules/notifications/wechat/adapter.js';

const deviceId = randomUUID(), other = randomUUID(), id = `fcm:${deviceId}`;
const success = () => Response.json({ name: 'projects/example/messages/0:123%abc' });
const unregistered = () => Response.json({ error: { status: 'NOT_FOUND', details: [
  { '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' },
] } }, { status: 404 });

function setup(t: TestContext, configured = true) {
  const f = wechatFixture(), gate = new FakeDeviceGate();
  for (const key of [deviceId, other]) {
    gate.devices.set(key, { active: true, revision: 0, generation: 1, state: 'unconfigured' });
    f.outbox.ensureChannel(`fcm:${key}`, 'fcm');
  }
  const clock = { ms: Date.parse('2026-10-28T00:00:00.000Z') }, now = () => new Date(clock.ms).toISOString();
  const calls: { url: string; options: RequestInit }[] = [];
  const transport = { access: async () => 'short-ticket', response: async () => success() };
  const options = {
    ...(configured ? { auth: { projectId: 'example', accessToken: () => transport.access() } } : {}),
    now: () => clock.ms,
    request: async (url: string | URL | Request, options: RequestInit = {}) => {
      calls.push({ url: String(url), options });
      return transport.response();
    },
  };
  const registrationGate = {
    expirePush(key, snapshot) {
      gate.devices.set(key, { ...snapshot, state: 'removed' });
      const channel = f.outbox.channel(`fcm:${key}`);
      f.outbox.resetBinding(channel.id, channel.version, now());
    },
    snapshot: key => gate.snapshot(key),
    commitPush(input, generation) {
      const previous = gate.snapshot(input.deviceId);
      gate.commitPush(input, generation);
      if (previous?.state === 'ready' && input.state !== 'ready') {
        const channel = f.outbox.channel(`fcm:${input.deviceId}`);
        f.outbox.resetBinding(channel.id, channel.version, now());
      }
    },
  } satisfies ConstructorParameters<typeof FcmRegistrationService>[1];
  const push = new FcmRegistrationService(new FcmSecrets(f.root), registrationGate, f.outbox, options);
  const worker = new NotificationDeliveryService(f.outbox, [push.adapter, new WechatNotificationAdapter(f.service)], now);
  const manage = new NotificationChannelManagementService(f.outbox, f.service, now, push);
  const register = (revision = 1, token = 'private-device-token', key: string = deviceId) =>
    push.update({ deviceId: key, revision, state: 'ready', token }, 1);
  const command = () => ({ commandId: randomUUID(), version: f.outbox.channel(id).version });
  const sendTest = () => manage.test(id, command());
  const confirm = (deliveryId: string) => manage.confirm(id, { ...command(), deliveryId, received: true });
  const enable = (enabled = true) => manage.setEnabled(id, { ...command(), enabled });
  async function activate() {
    await register();
    const record = sendTest();
    await worker.tick();
    confirm(record.id);
    enable();
  }
  const message = () => JSON.parse(String(calls.at(-1)!.options.body)).message;
  const path = (revision: number) => join(f.root, 'private', 'fcm', 'tokens', `${deviceId}.${revision}`);
  t.after(async () => { await worker.close(); await push.close(); f.close(); });
  return { ...f, clock, now, gate, registrationGate, options, push, transport, calls, worker, manage, register, sendTest, confirm, enable, activate, message, path };
}

test('手机推送区分首次等待、手机未配置、权限被拒和登记失效', async t => {
  const f = setup(t);
  const inspect = () => f.push.inspect(f.outbox.channel(id));
  const waiting = { state: 'waiting', diagnostic: '正在等待手机登记，请在手机上打开 APP 并保持联网。' };
  assert.deepEqual(inspect(), waiting);
  await f.push.update({ deviceId, revision: 1, state: 'unconfigured' }, 1);
  assert.deepEqual(inspect(), { state: 'waiting', diagnostic: '手机上的 APP 不含推送配置，请安装带推送配置的版本。' });
  await f.push.update({ deviceId, revision: 2, state: 'denied' }, 1);
  assert.deepEqual(inspect(), { state: 'waiting', diagnostic: '请在手机系统设置里允许 Multivac 发送通知。' });
  await f.push.update({ deviceId, revision: 3, state: 'removed' }, 1);
  assert.deepEqual(inspect(), waiting);
  await f.register(4);
  assert.deepEqual(inspect(), { state: 'ready' });
  writeFileSync(f.path(4), '');
  assert.deepEqual(inspect(), { state: 'waiting', diagnostic: '电脑无法读取手机推送资料，请检查推送文件及其权限。' });
  unlinkSync(f.path(4));
  assert.deepEqual(inspect(), waiting);
});

test('未配置服务账号仍能登记；暂停、重启清孤儿、同版幂等、乱序及跨设备冲突', async t => {
  const f = setup(t, false);
  assert.equal(f.push.configured(), false);
  assert.deepEqual(f.push.inspect(f.outbox.channel(id)), { state: 'waiting',
    diagnostic: '电脑端尚未配置可用的推送服务账号，请按 apps/mobile/README.md 放好配置文件后重启 Multivac。' });
  await f.register(3);
  await f.register(3);
  await assert.rejects(f.register(2), { code: 'STALE_PUSH' });
  await assert.rejects(f.register(3, 'different'), { code: 'STALE_PUSH' });
  await assert.rejects(f.register(4, 'private-device-token', other), { code: 'TOKEN_CONFLICT' });
  assert.equal(readFileSync(f.path(3), 'utf8'), 'private-device-token');
  assertPrivateFile(f.path(3));
  assert.equal(JSON.stringify(f.manage.list()).includes('private-device-token'), false);
  f.sendTest(); await f.worker.tick();
  assert.equal(f.calls.length, 0);
  assert.equal(f.manage.records(id, 0, 1).items[0]!.state, 'waiting');
  f.gate.devices.set(deviceId, { ...f.gate.snapshot(deviceId)!, active: false });
  assert.deepEqual(f.push.inspect(f.outbox.channel(id)), { state: 'waiting', diagnostic: '远程访问已暂停，请在电脑端重新开启远程访问。' });
  await assert.rejects(f.register(4), { code: 'DEVICE_INVALID' });
  writeFileSync(f.path(5), 'orphan', { mode: 0o600 });
  await f.push.close();
  const restart = new FcmRegistrationService(new FcmSecrets(f.root), f.registrationGate, f.outbox, f.options);
  assert.equal(existsSync(f.path(5)), false);
  assert.equal(existsSync(f.path(3)), true);
  await restart.close();
});

test('只接受最新未过期测试；远程暂停保留确认、手动暂停需重测；微信仍可独立管理', async t => {
  const f = setup(t);
  await f.register();
  const first = f.sendTest();
  assert.throws(() => f.confirm(first.id));
  await f.worker.tick();
  const second = f.sendTest(); await f.worker.tick();
  assert.throws(() => f.confirm(first.id));
  assert.throws(() => f.enable());
  f.clock.ms = Date.parse(second.expiresAt);
  assert.throws(() => f.confirm(second.id));
  await f.activate();
  const active = f.gate.snapshot(deviceId)!;
  f.gate.devices.set(deviceId, { ...active, active: false });
  const paused = f.manage.list().items.find(c => c.id === id)!;
  assert.equal(paused.enabled, true); assert.equal(paused.readiness, 'waiting'); assert.ok(paused.receivedConfirmedAt);
  f.gate.devices.set(deviceId, active);
  await f.register(2, 'refreshed');
  assert.equal(f.outbox.channel(id).receivedConfirmedAt, paused.receivedConfirmedAt);
  f.enable(false); assert.throws(() => f.enable());
  assert.throws(() => f.manage.wechatStatus(id));
  assert.ok(f.manage.wechatStatus(WECHAT_CHANNEL_ID));
  const wechat = f.manage.test(WECHAT_CHANNEL_ID, { commandId: 'wechat', version: 1 });
  await f.worker.tick();
  assert.equal(f.outbox.delivery(wechat.id).state, 'waiting');
  assert.equal(f.outbox.channel(id).testedDeliveryId, null);
});

test('HTTP v1 仅 data；测试编号、数量聚合、提醒码点截断和临发 TTL', async t => {
  const f = setup(t);
  await f.activate();
  const first = f.manage.records(id, 0, 1).items[0]!;
  assert.equal(f.calls[0]!.url, 'https://fcm.googleapis.com/v1/projects/example/messages:send');
  assert.equal(f.calls[0]!.options.redirect, 'error');
  assert.equal(f.calls[0]!.options.method, 'POST');
  assert.equal(new Headers(f.calls[0]!.options.headers).get('authorization'), 'Bearer short-ticket');
  assert.deepEqual(f.message(), { token: 'private-device-token', android: { priority: 'HIGH', ttl: '86400s' },
    data: { v: '1', deviceId, eventId: first.localMessageId, kind: 'test', expiresAt: first.expiresAt } });
  f.outbox.syncInboxCount(1, true, f.now()); f.outbox.syncInboxCount(4, true, f.now());
  f.clock.ms += 2500; await f.worker.tick();
  const count = f.manage.records(id, 0, 1).items[0]!;
  assert.deepEqual(f.message().data, { v: '1', deviceId, eventId: count.localMessageId, kind: 'inbox-count', count: '4', expiresAt: count.expiresAt });
  assert.equal(f.message().android.ttl, '86397s');
  const reminder = f.notification('long', f.now());
  const text = '😀\n"'.repeat(1000);
  f.db.prepare('UPDATE inbox_notification SET record_json=? WHERE id=?').run(JSON.stringify({ ...reminder, text }), reminder.id);
  await f.worker.tick();
  const data = f.message().data;
  assert.equal(data.kind, 'reminder'); assert.equal(data.notificationId, reminder.id);
  assert.ok(Buffer.byteLength(JSON.stringify(data)) <= 3500);
  assert.ok(data.text.endsWith('…')); assert.ok(text.startsWith(data.text.slice(0, -1)));
  assert.doesNotMatch(data.text, /\p{Cs}/u);
  f.notification('late', f.now());
  f.transport.access = async () => { f.clock.ms += 86_399_001; return 'ticket'; };
  await f.worker.tick(); assert.equal(f.calls.length, 3);
  f.clock.ms += 1000; await f.worker.tick(); assert.equal(f.records(id)[0].state, 'expired');
});

test('OAuth 等待期间已确认、暂停或撤销均不外发；撤销后不可见且拒绝新命令', async t => {
  const f = setup(t); await f.activate();
  const reminder = f.notification('ack', f.now());
  f.transport.access = async () => {
    f.reminders.acknowledge(reminder.id, reminder.revision, 'ack', 'ack', f.now()); return 'ticket';
  };
  await f.worker.tick(); await f.worker.tick();
  assert.equal(f.records(id)[0].state, 'cancelled');
  f.notification('pause', f.now());
  f.transport.access = async () => { f.enable(false); return 'ticket'; };
  await f.worker.tick();
  f.sendTest();
  f.transport.access = async () => {
    f.gate.devices.delete(deviceId); f.push.invalidate(deviceId); return 'ticket';
  };
  await f.worker.tick();
  assert.equal(f.calls.length, 1);
  assert.equal(existsSync(f.path(1)), false);
  assert.equal(f.manage.list().items.some(c => c.id === id), false);
  assert.throws(() => f.sendTest(), { code: 'NOT_FOUND' });
  assert.throws(() => f.manage.records(id, 0, 1), { code: 'NOT_FOUND' });
});

test('OAuth 迟到且代次已变：即使没有收到取消信号也必须阻断请求', async t => {
  const f = setup(t);
  await f.register();
  const record = f.sendTest();
  let resume!: (value: string) => void;
  const ticket = new Promise<string>(resolve => { resume = resolve; });
  f.transport.access = () => ticket;
  const pending = f.worker.tick();
  assert.equal(f.outbox.delivery(record.id).state, 'sending');
  f.gate.devices.set(deviceId, { ...f.gate.snapshot(deviceId)!, generation: 2 });
  resume('late'); await pending;
  assert.equal(f.calls.length, 0);
  assert.equal(f.outbox.delivery(record.id).state, 'pending');
});

test('发送后中断或成功响应缺合法 name：未知不重放；仅同版 UNREGISTERED 清除登记', async t => {
  const f = setup(t); await f.activate();
  for (const response of [async () => { throw new Error('private-device-token'); }, async () => Response.json({ name: 'wrong' })]) {
    f.transport.response = response;
    f.notification(randomUUID(), f.now());
    await f.worker.tick(); f.outbox.recover(f.now()); await f.worker.tick();
    const record = f.records(id)[0];
    assert.equal(record.state, 'unknown'); assert.equal(record.attempts, 1);
    assert.equal(JSON.stringify(record).includes('private-device-token'), false);
  }
  f.notification('old', f.now());
  f.transport.response = async () => { await f.register(2, 'fresh'); return unregistered(); };
  await f.worker.tick(); assert.equal(f.outbox.channel(id).enabled, true); assert.equal(readFileSync(f.path(2), 'utf8'), 'fresh');
  f.notification('current', f.now()); f.transport.response = async () => unregistered(); await f.worker.tick();
  assert.equal(f.outbox.channel(id).enabled, false); assert.equal(existsSync(f.path(2)), false);
  assert.equal(f.records(id)[0].state, 'failed');
  await assert.rejects(f.register(2, 'fresh'), { code: 'STALE_PUSH' });
  await f.register(3, 'next');
  const binding = f.outbox.channel(id).bindingGeneration;
  await f.push.update({ deviceId, revision: 4, state: 'denied' }, 1);
  assert.equal(f.outbox.channel(id).bindingGeneration, binding + 1);
  assert.equal(existsSync(f.path(3)), false);
});

test('登记文件丢失：同版本对账拒绝，重登不能继承原确认', async t => {
  const f = setup(t); await f.activate();
  const binding = f.outbox.channel(id).bindingGeneration;
  unlinkSync(f.path(1));
  await assert.rejects(f.register(), { code: 'STALE_PUSH' });
  await assert.rejects(f.register(), { code: 'STALE_PUSH' });
  await f.register(2);
  assert.equal(f.outbox.channel(id).bindingGeneration, binding + 1);
  assert.equal(f.outbox.channel(id).enabled, false);
  assert.equal(f.outbox.channel(id).receivedConfirmedAt, null);
});

test('设备静音与自测独立于电脑确认，限频且不会发送给其他手机', async t => {
  const f = setup(t);
  await f.activate();
  await f.register(1, 'second-token', other);
  const confirmed = f.outbox.channel(id).receivedConfirmedAt;
  const test = () => f.manage.devicePush(deviceId, { test: true }).status;
  assert.equal(test(), 'queued');
  assert.equal(test(), 'limited');
  await f.worker.tick();
  assert.equal(f.calls.length, 2);
  assert.equal(f.message().data.deviceId, deviceId);
  assert.equal(f.message().data.kind, 'test');
  assert.equal(f.message().token, 'private-device-token');
  assert.equal(f.manage.devicePush(deviceId, { enabled: false }).enabled, false);
  assert.equal(f.manage.devicePush(other).enabled, true);
  f.outbox.syncInboxCount(3, true, f.now());
  f.clock.ms += 60000;
  assert.equal(test(), 'waiting');
  assert.equal(f.manage.devicePush(deviceId, { enabled: true }).channelEnabled, true);
  await f.worker.tick();
  assert.equal(f.calls.length, 2);
  assert.equal(f.outbox.channel(id).receivedConfirmedAt, confirmed);
  assert.equal(test(), 'queued');
  f.manage.devicePush(deviceId, { enabled: false });
  await f.worker.tick();
  assert.equal(f.calls.length, 2);
});

test('设备自测在电脑无配置时不排队', t => {
  const f = setup(t, false);
  assert.equal(f.manage.devicePush(deviceId, { test: true }).status, 'unconfigured');
  assert.equal(f.outbox.deliveries(id).total, 0);
});
