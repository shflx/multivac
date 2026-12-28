import test from 'node:test';
import assert from 'node:assert/strict';
import { McpAuthorizationService } from '../src/application/mcp-authorization-service.js';
import { InboxService } from '../src/application/inbox-service.js';
import type { HumanRequestService } from '../src/application/human-request-service.js';
import type { ToolAuthorizationService } from '../src/application/tool-authorization-service.js';
import { WorkbenchEvents } from '../src/application/workbench-events.js';
import { INBOX_MIGRATION, SqliteInboxRepository } from '../src/storage/sqlite-inbox-repository.js';
import { callPolicy, setCallPolicy } from '../src/modules/mcp/call-policy.js';
import { mcpFingerprint } from '../src/modules/mcp/mcp.js';
import { validateMcpArguments } from '../src/modules/mcp/arguments.js';
import { mcpAt, mcpFixture } from './fixtures/mcp-fixture.js';

function fixture() {
  const f = mcpFixture(); let clock = Date.parse(mcpAt), allowed = true, catalog = f.catalog;
  const permits = new McpAuthorizationService(f.repository, { catalog: () => catalog, async verify() { if (!allowed) throw new Error('宿主拒绝'); } }, () => {}, () => clock);
  f.repository.commit('ask-default', mcpFingerprint('ask-default'), mcpAt, tx => setCallPolicy(tx, 'service', null, { policy: 'ask' }));
  f.db.exec(INBOX_MIGRATION);
  const inbox = new InboxService({ list: () => [] } as unknown as HumanRequestService, { all: () => [] } as unknown as ToolAuthorizationService,
    new SqliteInboxRepository(f.db), new WorkbenchEvents(), undefined, permits);
  return { ...f, permits, inbox, deny: () => { allowed = false; }, advance: () => { clock += 11 * 60_000; }, changeCatalog: () => { catalog = { ...catalog, tools: [], version: mcpFingerprint('changed') }; } };
}

test('MCP readOnlyHint 不绕过询问策略；真实 Inbox 决定固定本次身份参数', async () => {
  const f = fixture();
  try {
    const { request } = await f.permits.request(f.identity, {});
    assert.ok(request);
    const { request: repeated } = await f.permits.request(f.identity, {});
    assert.equal(repeated!.requestId, request.requestId);
    assert.equal(f.inbox.page().pendingCount, 1);
    assert.deepEqual(f.inbox.get(`mcp:${request.requestId}`).mcp?.arguments, {});
    await assert.rejects(f.permits.authorize(request.requestId, f.identity, {}), /不适用于/);
    await assert.rejects(f.inbox.respond(`mcp:${request.requestId}`, { commandId: 'model-approve', revision: 1, decision: 'once' }), /只能由用户在界面/);
    const decided = await f.inbox.decide(`mcp:${request.requestId}`, { commandId: 'real-ui', revision: 1, decision: 'once' });
    assert.equal(decided.mcp?.status, 'allowed');
    assert.equal(f.inbox.page().pendingCount, 0);
    await f.permits.authorize(request.requestId, f.identity, {});
    await assert.rejects(f.permits.authorize(request.requestId, f.identity, { changed: true }), /不适用于/);
    await assert.rejects(f.permits.request(f.identity, { changed: true }), /参数不一致/);
    assert.equal((await f.inbox.decide(`mcp:${request.requestId}`, { commandId: 'real-ui', revision: 1, decision: 'once' })).mcp?.status, 'allowed');
    await assert.rejects(f.inbox.decide(`mcp:${request.requestId}`, { commandId: 'late-reject', revision: 1, decision: 'deny' }), /已终结/);
    f.permits.revoke('user-revoke', request.requestId, 2);
    await assert.rejects(f.permits.authorize(request.requestId, f.identity, {}), /不适用于/);
    assert.equal(f.inbox.get(`mcp:${request.requestId}`).status, 'invalidated');
  } finally { f.close(); }
});

test('MCP 授权过期、配置/账号/目录及宿主变化不能被旧决定绕过', async () => {
  for (const change of ['time', 'account', 'catalog', 'host'] as const) {
    const f = fixture();
    try {
      const { request } = await f.permits.request(f.identity, {});
    assert.ok(request);
      if (change === 'time') f.advance();
      if (change === 'catalog') f.changeCatalog();
      if (change === 'host') f.deny();
      if (change === 'account') f.repository.commit('revoke', mcpFingerprint('revoke'), mcpAt, tx => tx.put('account', { ...f.account, revision: 2, state: 'revoked' }, 1));
      const decision = await f.permits.decide(request.requestId, 1, 'once', 'decision');
      assert.equal(decision.status, change === 'time' ? 'expired' : 'invalidated');
      await assert.rejects(f.permits.authorize(request.requestId, f.identity, {}));
    } finally { f.close(); }
  }
});

test('MCP 用户拒绝、取消与恢复使待确认终结', async () => {
  const f = fixture();
  try {
    const { request } = await f.permits.request(f.identity, {});
    assert.ok(request);
    await f.permits.decide(request.requestId, 1, 'deny', 'deny');
    await assert.rejects(f.permits.authorize(request.requestId, f.identity, {}));
    const { request: next } = await f.permits.request({ ...f.identity, toolCallId: 'next' }, {});
    f.permits.cancelSession('session');
    assert.equal(f.permits.get(next!.requestId).status, 'cancelled');
    const { request: restart } = await f.permits.request({ ...f.identity, toolCallId: 'restart' }, {});
    f.permits.invalidatePending();
    assert.equal(f.permits.get(restart!.requestId).status, 'invalidated');
  } finally { f.close(); }
});

test('MCP 参数支持项目编号、常见格式和严格数值边界', () => {
  const schema = { type: 'object', properties: {
    projectKey: { type: 'string', pattern: '^[A-Za-z]{2,6}$' },
    date: { type: 'string', format: 'date' },
    url: { type: 'string', format: 'uri' },
    count: { type: 'integer', exclusiveMinimum: 0, exclusiveMaximum: 10 },
    label: { type: 'string', format: 'service-specific' },
  } };
  validateMcpArguments(schema, { projectKey: 'TP', date: '2024-02-29', url: 'https://example.test/', count: 1, label: '示例' });
  validateMcpArguments(schema, { projectKey: 'TP' });
  for (const args of [{ projectKey: 'T1' }, { projectKey: 'ABCDEFG' }, { date: '2025-02-29' }, { url: '/relative' }, { count: 0 }, { count: 10 }]) {
    assert.throws(() => validateMcpArguments(schema, args), /不符合/);
  }
  assert.throws(() => validateMcpArguments({ exclusiveMinimum: true }, {}), /支持范围/);
  assert.throws(() => validateMcpArguments({ pattern: '[' }, {}), /支持范围/);
  assert.throws(() => validateMcpArguments({ pattern: '^a*a*$' }, {}), /支持范围/);
});

test('MCP 参数 Schema 有界校验，不忽略不支持的引用或正则约束', () => {
  const schema = { type: 'object', properties: { count: { type: 'integer', minimum: 1 }, action: { enum: ['read'] } }, required: ['action'], additionalProperties: false };
  validateMcpArguments(schema, { action: 'read', count: 1 });
  assert.throws(() => validateMcpArguments(schema, { action: 'write', count: 1 }), /不符合/);
  assert.throws(() => validateMcpArguments(schema, { action: 'read', count: 0 }), /不符合/);
  assert.throws(() => validateMcpArguments(schema, { action: 'read', added: true }), /不符合/);
  assert.throws(() => validateMcpArguments({ type: 'object', properties: { ignored: { pattern: '(a+)+' } } }, {}), /支持范围/);
  assert.throws(() => validateMcpArguments({ $ref: 'https://external.test/schema' }, {}), /支持范围/);
  assert.throws(() => validateMcpArguments({ $ref: '#/constructor' }, {}), /支持范围/);

  // 局部 $defs/$ref（含递归引用）、allOf 及标准/厂商扩展注解可正常校验。
  const richSchema = {
    type: 'object',
    $defs: {
      Node: {
        type: 'object',
        properties: {
          name: { type: 'string', deprecated: true, 'x-google-identifier': true },
          child: { $ref: '#/$defs/Node', readOnly: true },
        },
        required: ['name'],
      },
    },
    properties: {
      root: { allOf: [{ $ref: '#/$defs/Node' }] },
    },
    required: ['root'],
  };
  validateMcpArguments(richSchema, { root: { name: 'a', child: { name: 'b' } } });
  assert.throws(() => validateMcpArguments(richSchema, { root: { name: 'a', child: {} } }), /不符合/);
});

test('Inbox 记住工具或服务策略，下次直接执行并保留其他工具覆盖', async () => {
  for (const decision of ['always-tool', 'always-service'] as const) {
    const f = fixture();
    try {
      f.repository.commit('overrides', mcpFingerprint('overrides'), mcpAt, tx => {
        setCallPolicy(tx, 'service', f.tool.toolId, { policy: 'ask' });
        setCallPolicy(tx, 'service', 'another-tool', { policy: 'deny' });
      });
      const { request } = await f.permits.request(f.identity, {});
      assert.ok(request);
      assert.deepEqual(request.effects, ['read']);
      const next = await f.inbox.decide(`mcp:${request.requestId}`, { commandId: 'remember', revision: 1, decision });
      assert.equal(next.mcp?.status, 'allowed');
      await f.permits.authorize(request.requestId, f.identity, {});
      const direct = await f.permits.request({ ...f.identity, toolCallId: 'direct' }, {});
      assert.equal(direct.call.authorizationId, null);
      assert.equal(f.inbox.page().pendingCount, 0);
      assert.equal(callPolicy(f.repository, 'service', 'another-tool'), 'deny');
      assert.equal(callPolicy(f.repository, 'service', 'unspecified'), decision === 'always-tool' ? 'ask' : 'allow');
    } finally { f.close(); }
  }
});
