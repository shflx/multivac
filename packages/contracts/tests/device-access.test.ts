import assert from 'node:assert/strict';
import test from 'node:test';
import { Value } from 'typebox/value';
import {
  AccessIdentitySchema, DailyConvertSchema, DeviceDailyLinksSchema, DeviceRunSchema, DeviceSessionsSchema,
  MobileReadySchema, type AccessIdentity, type ConvertExisting,
} from '../src/index.js';

test('身份互斥，不公开票据或设备标识', () => {
  const identities: AccessIdentity[] = [
    { kind: 'local', authenticated: true }, { kind: 'device', authenticated: true },
    { kind: 'remote', authenticated: false, remoteEnabled: true },
    { kind: 'remote', authenticated: false, remoteEnabled: false },
  ];
  for (const identity of identities) {
    assert.ok(Value.Check(AccessIdentitySchema, identity));
    for (const patch of [{ authenticated: !identity.authenticated }, { loginKey: 'key' }, { deviceId: 'id' }, { kind: 'browser' }]) {
      assert.ok(!Value.Check(AccessIdentitySchema, { ...identity, ...patch }));
    }
  }
  assert.ok(!Value.Check(AccessIdentitySchema, { kind: 'remote', authenticated: false }));
  assert.ok(!Value.Check(AccessIdentitySchema, { kind: 'device', authenticated: true, remoteEnabled: true }));
});

test('设备列表、运行和关联只接受投影字段', () => {
  const session = { sessionId: 's', title: '会话', workspaceId: 'w', createdAt: 'now', projectTitle: null };
  assert.ok(Value.Check(DeviceSessionsSchema, { sessions: [session] }));
  assert.ok(!Value.Check(DeviceSessionsSchema, { sessions: [{ ...session, originText: 'private' }] }));
  const run = { runId: 'r', taskId: 't', sessionId: 's', status: 'running', createdAt: 'now', updatedAt: 'now' };
  assert.ok(Value.Check(DeviceRunSchema, run));
  assert.ok(!Value.Check(DeviceRunSchema, { ...run, baseline: 'private' }));
  const link = { itemId: 'i', taskId: 't' };
  assert.ok(Value.Check(DeviceDailyLinksSchema, { links: [link] }));
  assert.ok(!Value.Check(DeviceDailyLinksSchema, { links: [{ ...link, sessionId: 's' }] }));
});

test('ready 只允许桥版本 2', () => {
  assert.ok(Value.Check(MobileReadySchema, { bridge: 2, webBuild: 'build' }));
  for (const bridge of [1, 3, '2', null]) assert.ok(!Value.Check(MobileReadySchema, { bridge, webBuild: 'build' }));
});

test('仅转换已有事项允许空项目和说明，旧报文不补默认值', () => {
  const existing: ConvertExisting = { kind: 'convert', commandId: 'c', id: 'i', revision: 1, projectId: 'p', title: '任务' };
  assert.deepEqual(Value.Parse(DailyConvertSchema, existing), existing);
  assert.ok(Value.Check(DailyConvertSchema, { ...existing, projectId: null }));
  assert.ok(Value.Check(DailyConvertSchema, { ...existing, projectId: null, note: ` ${'字'.repeat(2000)} ` }));
  for (const patch of [{ note: '字'.repeat(2001) }, { note: null }, { projectId: '' }, { projectId: undefined }, { extra: true }]) {
    assert.ok(!Value.Check(DailyConvertSchema, { ...existing, ...patch }));
  }
  const draft = { title: '事项', date: null, time: null, deadline: null, important: false, projectId: null, source: null };
  const create = { kind: 'createWithTask', commandId: 'c', projectId: 'p', title: '任务', draft };
  assert.ok(Value.Check(DailyConvertSchema, create));
  assert.ok(!Value.Check(DailyConvertSchema, { ...create, projectId: null }));
  assert.ok(!Value.Check(DailyConvertSchema, { ...create, note: '说明' }));
});
