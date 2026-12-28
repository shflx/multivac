import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { InternalToolService } from '../src/application/internal-tools/internal-tool-service.js';
import { MCP_EXECUTION_TOOLS } from '../src/application/internal-tools/mcp-tools.js';
import { createPiInternalToolSet } from '../src/runtime/executors/pi-internal-tools.js';
import { FakeCoordinatorAdapter } from '../src/runtime/executors/fake-coordinator-adapter.js';
import { SqliteAssistantStore } from '../src/storage/sqlite-assistant-store.js';
import { InboxService } from '../src/application/inbox-service.js';
import type { HumanRequestService } from '../src/application/human-request-service.js';
import type { ToolAuthorizationService } from '../src/application/tool-authorization-service.js';
import { WorkbenchEvents } from '../src/application/workbench-events.js';
import { setCallPolicy } from '../src/modules/mcp/call-policy.js';
import { McpRuleService } from '../src/modules/mcp/rules.js';
import { McpExecutionService } from '../src/application/mcp-execution-service.js';
import { McpConnections } from '../src/modules/mcp/connections.js';
import { McpError, mcpFingerprint } from '../src/modules/mcp/mcp.js';
import { mcpExecutionFixture, until } from './fixtures/mcp-execution-fixture.js';
import { mcpTemporaryDirectory } from './fixtures/mcp-fixture.js';
import { testToolServices } from './fixtures/tool-services.js';
import { testApplicationEnvironment } from './fixtures/test-environment.js';

const signal = () => new AbortController().signal;

test('MCP 公共工具经 Pi 工具桥与 Fake harness 注入，原调用等待真实决定且重放不重复执行', async () => {
  const f = await mcpExecutionFixture(), ledger = new SqliteAssistantStore(':memory:');
  const fake = new FakeCoordinatorAdapter({ promptScenario: 'internalTools', promptDelayMs: 0, seedsHistory: () => false });
  try {
    ledger.sessions.insertIfAbsent({ sessionId: 'session', title: 'MCP 工具桥测试', kind: 'work', workspaceId: ledger.sessions.listAll()[0]!.workspaceId,
      createdAt: new Date().toISOString(), workingDirectory: { kind: 'session-temp', path: '/workspace' } });
    f.mcp.prepare('session', 'unclassified');
    assert.deepEqual(f.mcp.list('session', 'unclassified')[0]!.effects, ['read']);
    f.policy('ask');
    assert.equal(f.repository.list('classification').length, 0);
    f.mcp.prepare('session', 'command');
    const capabilityId = f.mcp.list('session', 'command')[0]!.capabilityId;
    const tools = new InternalToolService({ tools: MCP_EXECUTION_TOOLS, services: testToolServices({ mcp: f.mcp }), calls: ledger.internalToolCalls,
      currentTurn: () => ({ commandId: 'command', windowId: null }) });
    const pi = createPiInternalToolSet('session', tools), call = pi.definitions.find(value => value.name === 'call_mcp_tool')!;
    assert.equal(pi.definitions.length, 2);
    const args = { capabilityId, arguments: { query: '中文参数' } };
    const piCallId = `call_${'a'.repeat(124)}|fc_${'b'.repeat(123)}`;
    const pending = call.execute(piCallId, args, signal(), undefined, undefined as never);
    void pending.catch(() => {});
    await until(() => f.mcp.authorizations.all().length === 1);
    assert.equal(f.sent.filter(value => value.method === 'tools/call').length, 0);
    const request = f.mcp.authorizations.all()[0]!;
    assert.equal(request.identity.toolCallId, piCallId);
    assert.equal(f.repository.get('call', mcpFingerprint(['session', piCallId]))?.identity.toolCallId, piCallId);
    assert.deepEqual(request.arguments, args.arguments);
    assert.deepEqual(request.effects, ['read']);
    await f.mcp.authorizations.decide(request.requestId, request.revision, 'once', 'user-allow-pi');
    await f.mcp.authorizations.decide(request.requestId, request.revision, 'once', 'user-allow-pi');
    const allowed = f.mcp.authorizations.get(request.requestId);
    assert.throws(() => f.repository.commit('tamper-effects', mcpFingerprint('tamper-effects'), new Date().toISOString(), tx => tx.put('authorization', {
      ...allowed, revision: allowed.revision + 1, effects: ['local-write'], revokedAt: new Date().toISOString(),
    }, allowed.revision)), /迁移冲突/u);
    const result = await pending;
    assert.match(JSON.stringify(result), /实际结果/); assert.equal(JSON.stringify(result).includes('fixture-secret'), false);
    await call.execute(piCallId, args, signal(), undefined, undefined as never);
    assert.equal(f.sent.filter(value => value.method === 'tools/call').length, 1);
    const ready = await fake.createSession({ assistantSessionId: 'session', workingDirectory: { kind: 'session-temp', path: '/workspace' }, internalTools: tools,
      config: { systemPrompt: '', authorizedContext: [], model: { source: 'base', provider: 'fixture', modelId: 'fixture', thinkingLevel: 'off' }, retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 }, compaction: { enabled: false, reserveTokens: 0, keepRecentTokens: 0 } } });
    assert.equal(ready.ok, true);
    const fakePending = fake.prompt('session', `内部工具：call_mcp_tool#fake-call ${JSON.stringify(args)}`);
    await until(() => f.mcp.authorizations.all().length === 2);
    const second = f.mcp.authorizations.all().find(value => value.identity.toolCallId === 'fake-call')!;
    await f.mcp.authorizations.decide(second.requestId, second.revision, 'once', 'user-allow-fake');
    assert.equal((await fakePending).ok, true);
    assert.equal(f.sent.filter(value => value.method === 'tools/call').length, 2);
    assert.deepEqual(f.leases, ['starting', 'settled', 'starting', 'settled']);
    f.mcp.authorizations.revoke('user-revoke-pi', allowed.requestId, allowed.revision);
    await assert.rejects(call.execute(piCallId, args, signal(), undefined, undefined as never), /result-recorded/u);
    assert.equal(f.sent.filter(value => value.method === 'tools/call').length, 2);
  } finally { fake.dispose(); ledger.close(); await f.dispose(); }
});

test('Pi 收到脱敏的 MCP 失败阶段和发送事实，重放只核对原调用', async (t) => {
  const f = await mcpExecutionFixture(), ledger = new SqliteAssistantStore(':memory:');
  t.after(async () => { ledger.close(); await f.dispose(); });
  ledger.sessions.insertIfAbsent({ sessionId: 'session', title: 'MCP 失败回传', kind: 'work', workspaceId: ledger.sessions.listAll()[0]!.workspaceId,
    createdAt: new Date().toISOString(), workingDirectory: { kind: 'session-temp', path: '/workspace' } });
  f.policy('ask'); f.mcp.prepare('session', 'command');
  const capabilityId = f.mcp.list('session', 'command')[0]!.capabilityId;
  const tools = new InternalToolService({ tools: MCP_EXECUTION_TOOLS, services: testToolServices({ mcp: f.mcp }), calls: ledger.internalToolCalls,
    currentTurn: () => ({ commandId: 'command', windowId: null }) });
  const pi = createPiInternalToolSet('session', tools).definitions.find(value => value.name === 'call_mcp_tool')!;
  const execute = (id: string, args: Record<string, unknown> = {}) => pi.execute(id, { capabilityId, arguments: args }, signal(), undefined, undefined as never);
  const failures = (expected: { errorCode: string; stage: string; requestState: string }, id?: string) => (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.doesNotMatch(error.message, /fixture-secret|实际结果|稍后重试/u);
    const { errorCode, stage, requestState, callId, nextStep } = JSON.parse(error.message);
    assert.deepEqual({ errorCode, stage, requestState }, expected);
    assert.equal(callId, id ? mcpFingerprint(['session', id]) : undefined);
    if (requestState !== 'not-sent') assert.match(nextStep, /核对原调用/u);
    return true;
  };
  const count = () => f.sent.filter(message => message.method === 'tools/call').length;
  const decide = async (id: string, decision: 'once' | 'deny') => {
    const find = () => f.mcp.authorizations.all().find(value => value.identity.toolCallId === id);
    await until(() => !!find());
    const request = find()!;
    return f.mcp.authorizations.decide(request.requestId, request.revision, decision, `decision-${id}`);
  };

  const invalid = failures({ errorCode: 'invalid-config', stage: 'validation', requestState: 'not-sent' });
  assert.throws(() => pi.prepareArguments!({ capabilityId: 'invalid' }), invalid);
  await assert.rejects(execute('invalid-schema', { query: 3 }), invalid);
  await assert.rejects(execute('x'.repeat(257)), failures({ errorCode: 'invalid-config', stage: 'registration', requestState: 'not-sent' }));
  assert.equal(f.mcp.authorizations.all().length, 0);
  assert.equal(count(), 0);

  const denied = assert.rejects(execute('denied'), failures({ errorCode: 'authorization-invalid', stage: 'authorization', requestState: 'not-sent' }, 'denied'));
  await decide('denied', 'deny'); await denied;

  const redactor = f.host.redactor;
  f.host.redactor = async () => { throw new McpError('credential-unavailable', 'fixture-secret'); };
  const credential = assert.rejects(execute('credential'), failures({ errorCode: 'credential-unavailable', stage: 'pre-send', requestState: 'not-sent' }, 'credential'));
  await decide('credential', 'once'); await credential;
  f.host.redactor = redactor;
  assert.equal(count(), 0);

  // 许可在工具响应已经持久化后撤销，Pi 只得到交付失败信息。
  const originalLease = f.host.lease;
  f.host.lease = (...args) => {
    if (args[1] === 'settled') {
      const request = f.mcp.authorizations.all().find(value => value.identity.toolCallId === 'delivery')!;
      assert.equal(f.repository.get('call', mcpFingerprint(['session', 'delivery']))?.state, 'succeeded');
      f.mcp.authorizations.revoke('revoke-after-result', request.requestId, request.revision);
    }
    return originalLease(...args);
  };
  const delivery = failures({ errorCode: 'authorization-invalid', stage: 'delivery', requestState: 'result-recorded' }, 'delivery');
  const blocked = assert.rejects(execute('delivery'), delivery);
  await decide('delivery', 'once'); await blocked;
  f.host.lease = originalLease;
  await assert.rejects(execute('delivery'), delivery);
  assert.equal(count(), 1);

  f.state.hang = true;
  // 快进客户端真实超时计时器，无需等待默认的 15 秒。
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const timeout = failures({ errorCode: 'timeout', stage: 'response', requestState: 'result-unknown' }, 'timeout');
  const unknown = assert.rejects(execute('timeout'), timeout);
  await decide('timeout', 'once'); await until(() => count() === 2);
  t.mock.timers.tick(15_000);
  await unknown;
  t.mock.timers.reset();
  await assert.rejects(execute('timeout'), timeout);
  assert.equal(f.repository.get('call', mcpFingerprint(['session', 'timeout']))?.state, 'unknown');
  assert.equal(count(), 2);
});

test('MCP 全局允许写工具，项目、智能体及 coordinator 规则可以收紧策略', async () => {
  const f = await mcpExecutionFixture();
  try {
    const settings = new McpRuleService(f.repository, { validate() {} });
    f.context.host = 'coordinator'; f.context.agentId = 'agent';
    f.repository.commit('write-effect', mcpFingerprint('write-effect'), new Date().toISOString(), tx => {
      setCallPolicy(tx, 'service', f.tool.toolId, { effects: ['external-write'] });
    });
    const list = (turn: string) => { f.mcp.prepare('session', turn); return f.mcp.list('session', turn); };
    const capability = list('allow')[0]!;
    assert.deepEqual(capability.effects, ['external-write']);
    const result = await f.mcp.invoke('session', 'allow', 'direct', capability.capabilityId, {}, signal());
    assert.equal(result.state, 'succeeded'); assert.equal(result.authorizationId, null);
    assert.equal(f.mcp.authorizations.all().length, 0);
    await f.mcp.invoke('session', 'allow', 'direct', capability.capabilityId, {}, signal());
    assert.equal(f.sent.filter(item => item.method === 'tools/call').length, 1);
    f.policy('deny', f.tool.toolId);
    settings.set('agent-allow', 'service', 0, { kind: 'agent', agentId: 'agent', enabled: true, preferred: true });
    assert.deepEqual(list('tool-deny'), []);
    f.policy('deny'); f.policy('allow', f.tool.toolId);
    assert.equal(list('tool-overrides').length, 1);
    f.state.changed = true;
    await f.connections.refresh(f.live.connection.connectionId, 'session');
    assert.notEqual(list('new-definition')[0]!.definitionVersion, capability.definitionVersion);
    assert.equal(list('new-definition')[0]!.policy, 'allow');
    settings.set('agent-deny', 'service', 1, { kind: 'agent', agentId: 'agent', enabled: false, preferred: true });
    assert.deepEqual(list('agent-deny'), []);
    settings.set('agent-enable', 'service', 2, { kind: 'agent', agentId: 'agent', enabled: true, preferred: false });
    settings.set('coordinator-deny', 'service', 0, { kind: 'coordinator', disabled: true });
    assert.deepEqual(list('coordinator-deny'), []);
  } finally { await f.dispose(); }
});

test('MCP Inbox 只公布已登记的调用，批准后复核失败仍未发送', async () => {
  const f = await mcpExecutionFixture(), ledger = new SqliteAssistantStore(':memory:');
  let release: () => void = () => {}, reading = false;
  try {
    ledger.sessions.insertIfAbsent({ sessionId: 'session', title: 'MCP 发送前中断', kind: 'work', workspaceId: ledger.sessions.listAll()[0]!.workspaceId,
      createdAt: new Date().toISOString(), workingDirectory: { kind: 'session-temp', path: '/workspace' } });
    const inbox = new InboxService({ list: () => [] } as unknown as HumanRequestService, { all: () => [] } as unknown as ToolAuthorizationService,
      ledger.inbox, new WorkbenchEvents(), undefined, f.mcp.authorizations);
    f.policy('ask'); f.mcp.prepare('session', 'command');
    const capabilityId = f.mcp.list('session', 'command')[0]!.capabilityId;
    const tools = new InternalToolService({ tools: MCP_EXECUTION_TOOLS, services: testToolServices({ mcp: f.mcp }), calls: ledger.internalToolCalls,
      currentTurn: () => ({ commandId: 'command', windowId: null }) });
    const pi = createPiInternalToolSet('session', tools).definitions.find(value => value.name === 'call_mcp_tool')!;
    const execute = (id: string) => pi.execute(id, { capabilityId, arguments: {} }, signal(), undefined, undefined as never);
    const count = () => f.sent.filter(message => message.method === 'tools/call').length;
    const approve = async (id: string) => {
      const item = () => inbox.page().items.find(value => value.mcp?.identity.toolCallId === id);
      await until(() => !!item());
      const request = item()!;
      const registered = f.repository.get('call', mcpFingerprint(['session', id]));
      assert.equal(registered?.state, 'prepared');
      assert.equal(registered?.authorizationId, request.mcp!.requestId);
      assert.equal(request.sessionId, 'session');
      await inbox.decide(request.id, { revision: request.revision, decision: 'once', commandId: `allow-${id}` });
    };

    // 触发器只在同一调用的许可已经写入 SQLite 后拒绝 prepared 写入。
    f.db.exec(`CREATE TRIGGER reject_prepared BEFORE INSERT ON mcp_fact
      WHEN NEW.kind = 'call' AND EXISTS (
        SELECT 1 FROM mcp_fact WHERE kind = 'authorization' AND id = json_extract(NEW.record_json, '$.authorizationId')
      ) BEGIN SELECT RAISE(ABORT, 'fixture-secret'); END`);
    await assert.rejects(execute('registration-failed'), (error: Error) => {
      const receipt = JSON.parse(error.message);
      assert.equal(receipt.errorCode, 'ledger-unavailable');
      assert.equal(receipt.stage, 'registration');
      assert.equal(receipt.requestState, 'not-sent');
      assert.equal(receipt.callId, undefined);
      assert.doesNotMatch(error.message, /fixture-secret/u);
      return true;
    });
    assert.equal(inbox.page({ status: 'all' }).total, 0);
    assert.equal(f.repository.list('authorization').length, 0);
    assert.equal(f.repository.list('call').length, 0);
    assert.equal(count(), 0);
    f.db.exec('DROP TRIGGER reject_prepared');

    const normal = execute('normal');
    await approve('normal');
    assert.match(JSON.stringify(await normal), /实际结果/u);
    assert.equal(count(), 1);

    f.host.redactor = async () => { reading = true; await new Promise<void>(resolve => { release = resolve; }); return text => text; };
    const rejected = assert.rejects(execute('deferred'), (error: Error) => {
      const receipt = JSON.parse(error.message);
      assert.equal(receipt.errorCode, 'rule-denied');
      assert.equal(receipt.stage, 'pre-send');
      assert.equal(receipt.requestState, 'not-sent');
      assert.equal(receipt.callId, mcpFingerprint(['session', 'deferred']));
      return true;
    });
    await approve('deferred');
    await until(() => reading);
    new McpRuleService(f.repository, { validate() {} }).set('disable-during-read', 'service', 0, { kind: 'session', sessionId: 'session', disabled: true });
    release(); await rejected;
    const interrupted = f.repository.get('call', mcpFingerprint(['session', 'deferred']))!;
    assert.equal(interrupted.state, 'cancelled');
    assert.equal(interrupted.errorCode, 'rule-denied');
    assert.equal(interrupted.startedAt, null);
    assert.equal(inbox.page().pendingCount, 0);
    assert.equal(count(), 1);
    assert.deepEqual(f.leases, ['starting', 'settled']);
  } finally { release(); ledger.close(); await f.dispose(); }
});

test('MCP 并发同身份只执行一次，取消等待不调用工具，取消在途保留未知且不重放', async () => {
  const f = await mcpExecutionFixture();
  try {
    f.policy('ask'); f.mcp.prepare('session', 'command'); const capability = f.mcp.list('session', 'command')[0]!.capabilityId;
    const controller = new AbortController();
    const waiting = f.mcp.invoke('session', 'command', 'waiting', capability, {}, controller.signal);
    await until(() => f.mcp.authorizations.all().length === 1); controller.abort();
    await assert.rejects(waiting);
    assert.equal(f.mcp.authorizations.all()[0]!.status, 'cancelled');
    assert.equal(f.repository.get('call', mcpFingerprint(['session', 'waiting']))?.state, 'cancelled');
    assert.equal(f.sent.some(value => value.method === 'tools/call'), false);
    f.state.hang = true;
    const running = f.mcp.invoke('session', 'command', 'running', capability, {}, signal());
    assert.equal(f.mcp.invoke('session', 'command', 'running', capability, {}, signal()), running);
    await assert.rejects(f.mcp.invoke('session', 'command', 'running', capability, { different: true }, signal()), { errorCode: 'conflict' });
    await until(() => f.mcp.authorizations.all().length === 2);
    const request = f.mcp.authorizations.all().find(value => value.identity.toolCallId === 'running')!;
    await f.mcp.authorizations.decide(request.requestId, request.revision, 'once', 'allow-running');
    await until(() => f.sent.some(value => value.method === 'tools/call'));
    const stopped = f.mcp.cancelSession('session'); await assert.rejects(running); await stopped;
    const call = f.repository.get('call', mcpFingerprint(['session', 'running']))!;
    assert.equal(call.state, 'unknown'); assert.equal(f.mcp.stopped('session'), true);
    assert.equal(f.sent.filter(value => value.method === 'tools/call').length, 1);
    assert.equal(call.resultText, null);
  } finally { await f.dispose(); }
});

test('MCP 项目规则、工具定义及目录在许可前变化使本轮失效，不启动新工具操作', async () => {
  for (const change of ['rule', 'tool', 'directory'] as const) {
    const f = await mcpExecutionFixture();
    try {
      f.policy('ask'); f.mcp.prepare('session', 'command'); const capability = f.mcp.list('session', 'command')[0]!.capabilityId;
      const pending = f.mcp.invoke('session', 'command', change, capability, {}, signal());
      await until(() => f.mcp.authorizations.all().length === 1);
      if (change === 'rule') new McpRuleService(f.repository, { validate() {} }).set('disable', 'service', 0, { kind: 'session', sessionId: 'session', disabled: true });
      if (change === 'tool') f.state.changed = true;
      if (change === 'directory') f.state.directory = '/other';
      const request = f.mcp.authorizations.all()[0]!;
      assert.equal((await f.mcp.authorizations.decide(request.requestId, request.revision, 'once', `allow-${change}`)).status, 'invalidated');
      await assert.rejects(pending);
      assert.equal(f.sent.some(value => value.method === 'tools/call'), false);
    } finally { await f.dispose(); }
  }
});

test('MCP 异常重启逐步收尾旧连接，不伪造传输停止证据或覆盖既有确认', async () => {
  const f = await mcpExecutionFixture();
  try {
    const previous = f.live.connection;
    await f.mcp.close();
    const stopped = f.repository.get('connection', previous.connectionId)!;
    assert.ok(stopped.localStopConfirmedAt);
    const states = ['connecting', 'connected', 'closing', 'disconnected', 'failed'] as const;
    f.repository.commit('leftover-connections', mcpFingerprint(states), new Date().toISOString(), tx => {
      for (const state of states) {
        tx.put('connection', { ...previous, connectionId: `left-${state}`, revision: 1, state, localStopConfirmedAt: null }, 0);
      }
      tx.put('connection', { ...stopped, connectionId: 'already-failed', revision: 1, state: 'failed', errorCode: 'connection-failed' }, 0);
      tx.put('connection', { ...stopped, connectionId: 'legacy-closed', revision: 1, localStopConfirmedAt: null }, 0);
    });
    const connections = new McpConnections(f.repository, { async open() { throw Error('恢复不得重连'); } });
    const restarted = new McpExecutionService(f.repository, connections, f.host);
    assert.equal(connections.stopped('session'), false);
    await assert.rejects(connections.close('left-disconnected'), /未证明关闭/u);
    restarted.recover();
    const recovered = f.repository.list('connection');
    restarted.recover();
    assert.deepEqual(f.repository.list('connection'), recovered);
    assert.deepEqual(f.repository.get('connection', stopped.connectionId), stopped);
    assert.equal(f.repository.get('connection', 'legacy-closed')!.revision, 1);
    assert.equal(f.repository.get('connection', 'already-failed')!.localStopConfirmedAt, stopped.localStopConfirmedAt);
    for (const state of states) {
      const record = f.repository.get('connection', `left-${state}`)!;
      assert.equal(record.revision, state === 'connecting' || state === 'connected' ? 3 : 2);
      assert.equal(record.state, 'closed');
      assert.equal(record.localStopConfirmedAt, null);
      assert.equal(record.errorCode, 'result-unknown');
    }
    assert.equal(connections.stopped('session'), true);
    await connections.close('left-connected');
    assert.deepEqual(f.repository.list('connection'), recovered);
    await f.connections.connect('service', 'account', { sessionId: 'session', host: 'work' });
  } finally { await f.dispose(); }
});

test('MCP 重启将未开始与在途事实分别收敛，已有成功结果和未知结果都不重发', async () => {
  const f = await mcpExecutionFixture();
  try {
    f.policy('ask'); f.mcp.prepare('session', 'command'); const capability = f.mcp.list('session', 'command')[0]!.capabilityId;
    const pending = f.mcp.invoke('session', 'command', 'recover', capability, {}, signal());
    await until(() => f.mcp.authorizations.all().length === 1);
    const request = f.mcp.authorizations.all()[0]!;
    await f.mcp.authorizations.decide(request.requestId, request.revision, 'once', 'allow-recover'); await pending;
    const calls = f.sent.filter(value => value.method === 'tools/call').length;
    assert.equal((await f.mcp.invoke('session', 'command', 'recover', capability, {}, signal())).state, 'succeeded');
    assert.equal(f.sent.filter(value => value.method === 'tools/call').length, calls);
    const previous = f.repository.list('call')[0]!;
    f.repository.commit('interrupted', mcpFingerprint('interrupted'), new Date().toISOString(), tx => {
      const prepared = { ...previous, callId: 'interrupted', revision: 1, identity: { ...previous.identity, toolCallId: 'interrupted' }, state: 'prepared' as const, resultText: null, resultRef: null };
      tx.put('call', prepared, 0);
      tx.put('call', { ...prepared, revision: 2, state: 'running' }, 1);
      tx.put('call', { ...prepared, callId: 'not-yet-sent', identity: { ...previous.identity, toolCallId: 'not-yet-sent' }, startedAt: null }, 0);
    });
    await f.mcp.close();
    const recovered = new McpExecutionService(f.repository, new McpConnections(f.repository, { async open() { throw new Error('不得建连'); } }), f.host);
    recovered.recover(); recovered.recover();
    assert.equal(f.repository.get('call', 'interrupted')?.state, 'unknown');
    assert.equal(f.repository.get('call', 'not-yet-sent')?.state, 'cancelled');
    assert.equal(f.repository.get('call', 'not-yet-sent')?.errorCode, 'cancelled');
    assert.equal(f.repository.get('call', previous.callId)?.state, 'succeeded');
  } finally { await f.dispose(); }
});

test('MCP 后台任务从显式项目账号取得本轮本地能力，连接不复用其他会话且宿主拒绝不能覆盖', async () => {
  const f = await mcpExecutionFixture();
  try {
    f.policy('ask'); await f.mcp.close();
    Object.assign(f.context, { host: 'task', projectId: 'project', taskId: 'task', runId: 'run', agentId: 'agent' });
    new McpRuleService(f.repository, { validate() {} }).set('project-account', 'service', 0, { kind: 'project', projectId: 'project', excluded: false, accountId: 'account' });
    f.mcp.prepare('session', 'task-command');
    const capability = f.mcp.list('session', 'task-command')[0]!.capabilityId;
    const pending = f.mcp.invoke('session', 'task-command', 'task-call', capability, {}, signal());
    await until(() => f.mcp.authorizations.all().length === 1);
    const request = f.mcp.authorizations.all()[0]!;
    assert.equal(request.identity.runId, 'run'); assert.equal(request.identity.host, 'task');
    await f.mcp.authorizations.decide(request.requestId, request.revision, 'once', 'allow-task');
    assert.equal((await pending).state, 'succeeded'); assert.equal(f.state.opened, 2);
    f.host.transport = () => false;
    f.mcp.prepare('session', 'blocked-command'); assert.deepEqual(f.mcp.list('session', 'blocked-command'), []);
    assert.equal(f.state.opened, 2);
  } finally { await f.dispose(); }
});

test('MCP 候选准入与实际调用分开核对，准备快照不授予任务执行权限', async () => {
  const f = await mcpExecutionFixture();
  try {
    f.policy('ask');
    f.mcp.prepare('session', 'queued-command');
    const capabilityId = f.mcp.list('session', 'queued-command')[0]!.capabilityId;
    f.mcp.finishTurn('session');
    const context = f.host.context;
    f.host.context = (sessionId, commandId, phase) => {
      if (phase !== 'prepare') throw new McpError('rule-denied', '任务尚未运行，不允许实际调用。');
      return context(sessionId, commandId);
    };
    f.mcp.prepare('session', 'queued-command');
    assert.deepEqual(f.mcp.list('session', 'queued-command'), []);
    await assert.rejects(f.mcp.invoke('session', 'queued-command', 'queued-call', capabilityId, {}, signal()), { errorCode: 'rule-denied', requestState: 'not-sent' });
    assert.equal(f.sent.some(message => message.method === 'tools/call'), false);
    assert.equal(f.mcp.authorizations.all().length, 0);
  } finally { await f.dispose(); }
});

test('MCP 生产装配的 Fake 应用可在任务目录内启动和关闭，不启动服务进程或网络监听', async () => {
  const root = mcpTemporaryDirectory('bootstrap-');
  try {
    const { createMultivacApplication } = await import('../src/bootstrap/application.js');
    const app = createMultivacApplication(testApplicationEnvironment(root));
    try {
      await app.ready;
      assert.equal(app.mcp.hasActivity(), false);
      assert.ok(app.mcpAccounts);
      // 未配置 MCP 服务也必须经过真实任务准入、发送及停止流程，不能被候选快照拦截。
      const task = app.tasks.create({ commandId: 'create-task', title: '普通后台任务', goal: '保留原发送流程' }).task;
      await app.taskExecution.control(task.taskId, { commandId: 'start-task', revision: task.revision, action: 'start' });
      await app.taskExecution.idle();
      assert.equal(app.tasks.get(task.taskId).status, 'waiting');
      assert.equal(app.tasks.detail(task.taskId).runs![0]!.stopConfirmed, true);
    }
    finally { await app.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
