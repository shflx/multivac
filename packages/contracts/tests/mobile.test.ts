import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { Value } from 'typebox/value';
import * as m from '../src/index.js';
import vectors from './fixtures/mobile-hmac.json' with { type: 'json' };

const { start, serverNonce, expected } = vectors[0]!;
const { instanceId, deviceId, origin } = start;
const time = '2026-12-28T01:02:03.000Z';
const proof = { serverNonce, clientProof: expected.clientProof };
const qr = { instanceId, deviceId, origin, protocol: 1, key: Buffer.from(expected.k0Hex, 'hex').toString('base64url'), expiresAt: time };
const device = { deviceId, name: '手机📱', pairedAt: time, lastConnectedAt: null, channelId: `fcm:${deviceId}` };
const manifest = { protocol: 1, minBridge: 1, maxBridge: 1, webBuild: 'build' };

test('移动端请求和响应只收已知字段，挑战接受待协商版本', () => {
  for (const [schema, sample] of [
    [m.MobileQrRequest, { origin }], [m.MobileEmpty, {}], [m.MobileOk, { ok: true }], [m.MobileQr, qr],
    [m.MobileStart, { ...start, bridge: 2 }], [m.MobileChallenge, { serverNonce, serverProof: expected.serverProof }],
    [m.MobilePair, { ...proof, name: '手机A' }], [m.MobileFinish, proof],
    [m.MobilePush, { ...proof, revision: 2, state: 'ready', token: 'abc-_XYZ' }],
    [m.MobilePush, { ...proof, revision: 3, state: 'removed' }], [m.MobileManifest, manifest],
    [m.MobileDevices, { enabled: true, items: [device] }],
    [m.MobileSession, { expiresAt: time, serverTime: time, cookieName: `multivac_remote_${instanceId}`, webBuild: 'build', pushConfigured: false }],
    [m.MobileFailureBody, { error: { code: 'BAD_PROOF', message: '验证失败' } }],
  ] as const) {
    assert.ok(Value.Check(schema, sample), JSON.stringify(sample));
    assert.ok(!Value.Check(schema, { ...sample, extra: true }));
  }
});

test('拒绝非规范来源、凭据、时间、版本及状态混搭', () => {
  assert.ok(Value.Check(m.MobileOrigin, 'http://100.127.255.255'));
  for (const bad of ['http://100.63.0.1', 'http://100.128.0.1', 'http://100.64.0.1:80', 'http://100.64.0.1:0',
    'http://100.64.0.01', 'http://a@100.64.0.1', 'https://100.64.0.1', origin + '/', origin + '?', origin + '#']) {
    assert.ok(!Value.Check(m.MobileOrigin, bad), bad);
  }
  for (const name of [' a', 'a ', 'a\0b', 'a\ud800', '', 'a'.repeat(65)]) assert.ok(!Value.Check(m.MobilePair, { ...proof, name }));
  for (const patch of [{ key: 'A'.repeat(42) + 'B' }, { key: qr.key + '=' }, { deviceId: deviceId.toUpperCase() },
    { deviceId: deviceId.replace('4abc', '1abc') }, { protocol: 2 }, { expiresAt: '2026-02-30T00:00:00.000Z' }]) {
    assert.ok(!Value.Check(m.MobileQr, { ...qr, ...patch }));
  }
  assert.ok(!Value.Check(m.MobileManifest, { ...manifest, minBridge: 2 }));
  assert.ok(!Value.Check(m.MobileStart, { ...start, bridge: 0 }));
  assert.ok(!Value.Check(m.MobileFailureBody, { error: { code: 'UNKNOWN', message: '错误' } }));
  for (const patch of [{ state: 'ready' }, { state: 'denied', token: 'abc' }, { state: 'other' }, { state: 'removed', revision: 0 }]) {
    assert.ok(!Value.Check(m.MobilePush, { ...proof, revision: 1, ...patch }));
  }
});

function encode(...fields: (string | number)[]) {
  return Buffer.concat(fields.flatMap(field => {
    const bytes = Buffer.from(String(field));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    return [length, bytes];
  }));
}
const sign = (key: Buffer, bytes: Buffer) => createHmac('sha256', key).update(bytes).digest();

for (const { rootHex, pairNonce, start, serverNonce, args, expected } of vectors) {
  test(`Python 固定向量：${start.op}`, () => {
    assert.ok(Value.Check(m.MobileStart, start));
    const { instanceId, deviceId, origin, protocol, bridge, op, clientNonce } = start;
    const k0 = sign(Buffer.from(rootHex, 'hex'), encode('mv/device/1', instanceId, deviceId, origin));
    const k = sign(k0, encode('mv/active/1', pairNonce));
    assert.equal(k0.toString('hex'), expected.k0Hex);
    assert.equal(k.toString('hex'), expected.kHex);
    const key = op === 'pair' ? k0 : k;
    const fields = [protocol, bridge, op, instanceId, deviceId, origin, clientNonce, serverNonce];
    const server = encode('mv/server/1', ...fields);
    const client = encode('mv/client/1', ...fields, ...args);
    assert.equal(server.toString('hex'), expected.serverInputHex);
    assert.equal(client.toString('hex'), expected.clientInputHex);
    assert.equal(sign(key, server).toString('base64url'), expected.serverProof);
    assert.equal(sign(key, client).toString('base64url'), expected.clientProof);
    for (const altered of [server, encode('mv/client/1', ...fields, ...args, ''),
      encode('mv/client/1', ...fields.with(5, origin + '1'), ...args), encode('mv/client/1', ...fields.with(1, 2), ...args)]) {
      assert.notEqual(sign(key, altered).toString('base64url'), expected.clientProof);
    }
  });
}

test('并行替身复核代次与版本，监听可释放', async () => {
  const { FakeDeviceGate, fakeMobilePush, fakeMobileBridge } = await import('./mobile-fakes.js');
  const gate = new FakeDeviceGate();
  gate.devices.set(deviceId, { revision: 0, generation: 1, state: 'unconfigured', active: true });
  const service = fakeMobilePush(gate);
  const input = { deviceId, revision: 1, state: 'denied' } as const;
  await assert.rejects(service.update(input, 2), /DEVICE_INVALID/);
  await service.update(input, 1);
  await assert.rejects(service.update(input, 1), /STALE_PUSH/);
  const { bridge, emit } = fakeMobileBridge(deviceId);
  const events: string[] = [];
  const remove = bridge.listen(event => events.push(event.kind));
  emit({ kind: 'connected' });
  remove();
  emit({ kind: 'connected' });
  assert.deepEqual(events, ['connected']);
});
