import type { McpCall, McpCatalog, McpJson, McpOperationIdentity, McpService, McpTool } from '@multivac/contracts';
import { McpAuthorizationService, type McpOperationPolicy } from './mcp-authorization-service.js';
import { McpConnections } from '../modules/mcp/connections.js';
import { McpRules, type McpRuleContext } from '../modules/mcp/rules.js';
import { McpError, mcpCanonical, mcpFingerprint, type McpRepository } from '../modules/mcp/mcp.js';
import { McpCallFailure, mcpCallErrorCode, type McpCallStage } from '../modules/mcp/call-failure.js';
import { callPolicy, toolEffects } from '../modules/mcp/call-policy.js';
import { validateMcpArguments } from '../modules/mcp/arguments.js';

export interface McpExecutionHost {
  context(sessionId: string, commandId: string | null, phase?: 'prepare'): McpRuleContext & { workingDirectory: string };
  transport(service: McpService, context: ReturnType<McpExecutionHost['context']>): boolean;
  lease(sessionId: string, phase: 'starting' | 'settled' | 'progress', marker: string, bytes: number): number;
  redactor(accountId: string, revision: number): Promise<(text: string) => string>;
}
interface Opening { controller: AbortController; waiters: number; promise: Promise<string> }
interface Capability { capabilityId: string; identity: McpOperationIdentity; tool: McpTool; connectionId: string | null; preferred: boolean }

/** 公共工具端口；两个 harness 均只依赖同一个发现/调用入口，不取得授权决定方法。 */
export class McpExecutionService implements McpOperationPolicy {
  private readonly turns = new Map<string, Capability[]>();
  private readonly opening = new Map<string, Opening>();
  private readonly pending = new Map<string, { sessionId: string; fingerprint: string; controller: AbortController; signal: AbortSignal; reconnect: 'available' | 'used' | 'sent'; promise: Promise<McpCall> }>();
  readonly authorizations: McpAuthorizationService;
  constructor(private readonly repository: McpRepository, readonly connections: McpConnections, private readonly host: McpExecutionHost,
    changed: (id: string) => void = () => {}, private readonly now = () => new Date().toISOString(),
    private readonly connectionChanged: (serviceId: string) => void = () => {}) {
    this.authorizations = new McpAuthorizationService(repository, this, changed);
  }
  /** 发送时固定已发现的配置/账号/目录/工具及规则，之后目录刷新不得替换本轮身份。 */
  prepare(sessionId: string, commandId: string): void {
    const key = this.key(sessionId, commandId);
    if (this.turns.has(key)) return;
    const context = this.host.context(sessionId, commandId, 'prepare'), capabilities: Capability[] = [];
    const connections = this.connections.active(sessionId);
    for (const service of this.all('service')) {
      const active = connections.find(connection => connection.serviceId === service.serviceId);
      const actual = { ...context, accountId: active?.accountId ?? null, transportAllowed: this.host.transport(service, context) };
      const effective = new McpRules(this.repository).resolve(service.serviceId, actual);
      if (!effective.available || !effective.accountId) continue;
      const account = this.repository.get('account', effective.accountId)!;
      const catalog = this.all('catalog').filter(value => value.serviceId === service.serviceId && value.accountId === account.accountId
        && value.accountRevision === account.revision && value.configVersion === service.configVersion)
        .sort((a, b) => b.discoveredAt.localeCompare(a.discoveredAt) || b.catalogId.localeCompare(a.catalogId))[0];
      if (!catalog) continue;
      for (const tool of catalog.tools) {
        const identity: McpOperationIdentity = { serviceId: service.serviceId, serviceRevision: service.revision, configVersion: service.configVersion,
          accountId: account.accountId, accountRevision: account.revision, catalogVersion: catalog.version, toolId: tool.toolId,
          definitionVersion: tool.definitionVersion, sessionId, projectId: context.projectId, workingDirectory: context.workingDirectory,
          commandId, toolCallId: 'candidate', taskId: context.taskId, runId: context.runId, agentId: context.agentId, host: context.host, ruleVersions: effective.ruleVersions };
        if (callPolicy(this.repository, service.serviceId, tool.toolId) === 'deny') continue;
        capabilities.push({ capabilityId: mcpFingerprint(identity), identity, tool, preferred: effective.preferred, connectionId: active?.accountId === account.accountId ? active.connectionId : null });
      }
    }
    this.turns.set(key, capabilities.sort((a, b) => Number(b.preferred) - Number(a.preferred) || a.tool.name.localeCompare(b.tool.name) || a.tool.toolId.localeCompare(b.tool.toolId)));
  }
  list(sessionId: string, commandId: string | null) {
    const capabilities = commandId ? this.turns.get(this.key(sessionId, commandId)) ?? [] : [];
    return capabilities.flatMap(value => {
      try {
        this.assertSnapshot(value.identity);
        const effects = toolEffects(this.repository, value.identity.serviceId, value.tool);
        return [{ capabilityId: value.capabilityId, serviceId: value.identity.serviceId, toolId: value.tool.toolId, preferred: value.preferred,
          name: value.tool.name, description: value.tool.description, inputSchema: value.tool.inputSchema, definitionVersion: value.identity.definitionVersion,
          catalogVersion: value.identity.catalogVersion, effects, policy: callPolicy(this.repository, value.identity.serviceId, value.tool.toolId), ruleVersions: value.identity.ruleVersions }];
      } catch (error) { if (error instanceof McpError) return []; throw error; }
    });
  }
  invoke(sessionId: string, commandId: string | null, toolCallId: string, capabilityId: string, args: Record<string, McpJson>, signal: AbortSignal): Promise<McpCall> {
    args = structuredClone(args);
    const id = mcpFingerprint([sessionId, toolCallId]), fingerprint = mcpFingerprint({ commandId, capabilityId, args }), old = this.pending.get(id);
    if (old) {
      if (old.fingerprint !== fingerprint) return Promise.reject(new McpCallFailure('conflict', 'replay', 'result-unknown'));
      return old.promise;
    }
    const controller = new AbortController();
    const lifetime = AbortSignal.any([signal, controller.signal]);
    const promise = this.perform(sessionId, commandId, toolCallId, capabilityId, args, lifetime).finally(() => this.pending.delete(id));
    this.pending.set(id, { sessionId, fingerprint, controller, signal: lifetime, reconnect: 'available', promise });
    return promise;
  }
  private async perform(sessionId: string, commandId: string | null, toolCallId: string, capabilityId: string, args: Record<string, McpJson>, signal: AbortSignal): Promise<McpCall> {
    let stage: McpCallStage = 'validation';
    let call: McpCall | null = null;
    let leased = false, outputBytes = 0;
    const controller = new AbortController();
    const abort = () => {
      controller.abort();
      if (call?.state !== 'running') return;
      const cancelled = { ...call, revision: call.revision + 1, state: 'cancel-requested' as const };
      try { this.save(cancelled, call.revision); call = cancelled; } catch { /* 仍按已进入发送处理。 */ }
    };
    try {
      const capability = commandId ? this.turns.get(this.key(sessionId, commandId))?.find(value => value.capabilityId === capabilityId) : null;
      const callId = mcpFingerprint([sessionId, toolCallId]);
      stage = 'registration';
      const old = this.repository.get('call', callId);
      if (old) return await this.readReplay(old, commandId, capability, args, signal);
      if (signal.aborted) throw new McpError('cancelled', '本轮已停止。');
      stage = 'validation';
      if (!capability) throw new McpError('identity-changed', 'MCP 本轮能力不存在。');
      const identity = { ...capability.identity, toolCallId };
      this.assertSnapshot(identity);
      validateMcpArguments(capability.tool.inputSchema, args);
      // 建连只使用用户已选择的账号与宿主隔离，尚未发送 tools/call。
      stage = 'connection';
      await this.ensureConnection(capability, signal);
      stage = 'authorization';
      const { request, call: prepared } = await this.authorizations.request(identity, args, signal);
      call = prepared;
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      if (request) {
        const decision = await this.authorizations.wait(request.requestId, controller.signal);
        if (controller.signal.aborted) throw new McpError('cancelled', '本轮已停止。');
        if (decision.status === 'invalidated') this.authorizations.currentTool(identity);
        if (decision.status !== 'allowed') throw new McpError('authorization-invalid', '本次许可未生效。');
      }
      stage = 'pre-send';
      const redact = await this.host.redactor(identity.accountId, identity.accountRevision);
      await this.authorizations.authorize(prepared.authorizationId, identity, args);
      if (controller.signal.aborted) throw new McpError('cancelled', '本轮已停止。');
      const { client } = this.connection(capability);
      const result = await client.rpc('tools/call', { name: capability.tool.name, arguments: args }, controller.signal, () => {
        // 凭据和传输准备可能等待，真正发送前同步复核并记录发送意图。
        if (this.connection(capability).client !== client) throw new McpError('connection-failed', 'MCP 连接已更换。');
        this.authorizations.assertAuthorized(prepared.authorizationId, identity, args);
        this.assertSnapshot(identity);
        if (controller.signal.aborted) throw new McpError('cancelled', '本轮已停止。');
        this.host.lease(sessionId, 'starting', callId, Buffer.byteLength(mcpCanonical(args)));
        leased = true;
        if (controller.signal.aborted) throw new McpError('cancelled', '本轮已停止。');
        const running: McpCall = { ...prepared, revision: prepared.revision + 1, state: 'running', startedAt: this.now() };
        this.save(running, prepared.revision);
        call = running;
        this.pending.get(callId)!.reconnect = 'sent';
        stage = 'response';
      });
      stage = 'result-recording';
      const normalized = this.result(result, capability.tool); outputBytes = Buffer.byteLength(normalized.text);
      const text = redact(normalized.text).slice(0, 16000);
      const completed: McpCall = { ...call, revision: call.revision + 1, state: normalized.error ? 'failed' : 'succeeded',
        errorCode: normalized.error ? 'connection-failed' : null, resultText: text, resultRef: callId, finishedAt: this.now() };
      this.save(completed, call.revision);
      call = completed;
      stage = 'delivery';
      if (leased) {
        leased = false;
        this.host.lease(sessionId, 'settled', callId, outputBytes);
      }
      // 按原身份复核后才交付，撤销许可时只留下账本结果。
      await this.authorizations.authorize(prepared.authorizationId, identity, args);
      if (controller.signal.aborted) throw new McpError('cancelled', '本轮已停止。');
      return completed;
    } catch (error) {
      if (error instanceof McpCallFailure) throw error;
      const requestState = call?.resultRef ? 'result-recorded' : call?.startedAt ? 'result-unknown' : 'not-sent';
      const fallback = stage === 'delivery' || stage === 'result-recording' ? 'result-unknown' : 'connection-failed';
      const errorCode = mcpCallErrorCode(error, fallback);
      if (call && !call.resultRef) {
        const state = call.startedAt ? 'unknown' : 'cancelled';
        try { this.save({ ...call, revision: call.revision + 1, state, errorCode, finishedAt: this.now() }, call.revision); }
        catch { /* 原始记录仍用于恢复，不覆盖本次失败阶段。 */ }
      }
      throw new McpCallFailure(stage === 'registration' && !(error instanceof McpError) ? 'ledger-unavailable' : errorCode, stage, requestState, call?.callId);
    } finally {
      signal.removeEventListener('abort', abort);
      if (leased && call) {
        try { this.host.lease(sessionId, 'settled', call.callId, outputBytes); } catch { /* 保留已经确定的失败回执。 */ }
      }
    }
  }
  /** 外层回执重放只读原调用，并按当轮身份重新核对结果交付。 */
  async replay(sessionId: string, commandId: string | null, toolCallId: string, capabilityId: string, args: Record<string, McpJson>, signal: AbortSignal): Promise<McpCall> {
    const callId = mcpFingerprint([sessionId, toolCallId]);
    let call: McpCall | null;
    try { call = this.repository.get('call', callId); }
    catch { throw new McpCallFailure('ledger-unavailable', 'replay', 'result-unknown'); }
    if (!call) throw new McpCallFailure('result-unknown', 'replay', 'result-unknown');
    const capability = commandId ? this.turns.get(this.key(sessionId, commandId))?.find(value => value.capabilityId === capabilityId) : null;
    return this.readReplay(call, commandId, capability, args, signal);
  }
  private async readReplay(call: McpCall, commandId: string | null, capability: Capability | null | undefined, args: Record<string, McpJson>, signal: AbortSignal): Promise<McpCall> {
    const requestState = call.resultRef ? 'result-recorded' : call.startedAt || ['running', 'cancel-requested', 'unknown'].includes(call.state) ? 'result-unknown' : 'not-sent';
    if (call.argumentsFingerprint !== mcpFingerprint(args))
      throw new McpCallFailure('conflict', 'replay', requestState, call.callId);
    if (!capability || call.identity.commandId !== commandId || mcpCanonical(call.identity) !== mcpCanonical({ ...capability.identity, toolCallId: call.identity.toolCallId }))
      throw new McpCallFailure('identity-changed', 'replay', requestState, call.callId);
    if (!call.resultRef)
      throw new McpCallFailure(call.errorCode ?? 'result-unknown', 'replay', requestState, call.callId);
    try {
      this.authorizations.assertAuthorized(call.authorizationId, call.identity, args);
      this.assertSnapshot(call.identity);
      if (signal.aborted) throw new McpError('cancelled', '本轮已停止。');
    } catch (error) {
      throw new McpCallFailure(mcpCallErrorCode(error, 'result-unknown'), 'delivery', 'result-recorded', call.callId);
    }
    return call;
  }
  async verify(identity: McpOperationIdentity, _args: Record<string, McpJson>): Promise<void> {
    const capability = this.turns.get(this.key(identity.sessionId, identity.commandId))?.find(value => value.identity.toolId === identity.toolId && value.identity.accountId === identity.accountId);
    if (!capability) throw new McpError('identity-changed', 'MCP 本轮能力快照已失效。');
    this.assertSnapshot(identity);
    const pending = this.pending.get(mcpFingerprint([identity.sessionId, identity.toolCallId]));
    if (!pending || !capability.connectionId) throw new McpError('connection-failed', 'MCP 调用已结束或未连接。');
    const { signal } = pending, previous = capability.connectionId;
    try { await this.connections.refresh(previous, identity.sessionId, signal); }
    catch (error) {
      if (!(error instanceof McpError) || error.code !== 'connection-failed' || pending.reconnect !== 'available'
        || this.connections.active(identity.sessionId).some(item => item.connectionId === previous)) throw error;
      pending.reconnect = 'used';
      this.assertSnapshot(identity);
      const replacement = await this.ensureConnection(capability, signal, previous);
      await this.connections.refresh(replacement, identity.sessionId, signal);
    }
    this.assertSnapshot(identity);
  }
  catalog(identity: McpOperationIdentity): McpCatalog {
    const capability = this.turns.get(this.key(identity.sessionId, identity.commandId))?.find(value => value.identity.toolId === identity.toolId && value.identity.accountId === identity.accountId);
    if (!capability) throw new McpError('catalog-changed', 'MCP 本轮能力快照不存在。');
    return this.connection(capability).catalog;
  }
  finishTurn(sessionId: string): void {
    this.authorizations.cancelSession(sessionId);
    for (const key of this.turns.keys()) if (key.startsWith(this.key(sessionId, ''))) this.turns.delete(key);
  }
  async cancelSession(sessionId: string): Promise<void> {
    this.authorizations.cancelSession(sessionId);
    const pending = [...this.pending.values()].filter(value => value.sessionId === sessionId);
    for (const call of pending) call.controller.abort();
    const openings = [...this.opening].filter(([key]) => key.startsWith(this.key(sessionId, '')));
    await Promise.allSettled([...pending.map(call => call.promise), ...openings.map(([, opening]) => opening.promise)]);
    const active = this.connections.active(sessionId);
    await this.connections.closeSession(sessionId);
    for (const connection of active) this.connectionChanged(connection.serviceId);
    for (const key of this.turns.keys()) if (key.startsWith(this.key(sessionId, ''))) this.turns.delete(key);
  }
  recover(): void {
    this.authorizations.invalidatePending();
    for (const call of this.all('call')) if (['prepared', 'running', 'cancel-requested'].includes(call.state)) {
      const notSent = call.state === 'prepared';
      this.save({ ...call, revision: call.revision + 1, state: notSent ? 'cancelled' : 'unknown',
        errorCode: notSent ? 'cancelled' : 'result-unknown', finishedAt: this.now() }, call.revision);
    }
    // 重启只能收尾旧的连接记录，不能据此证明子进程已退出或远端调用已停止。
    for (const connection of this.all('connection')) {
      if (connection.state === 'closed') continue;
      const at = this.now();
      this.repository.commit(`connection-recovery:${connection.connectionId}:${connection.revision}`, mcpFingerprint(connection), at, tx => {
        let current = connection;
        if (connection.state === 'connecting' || connection.state === 'connected') {
          current = { ...connection, revision: connection.revision + 1, state: 'closing', updatedAt: at };
          tx.put('connection', current, connection.revision);
        }
        tx.put('connection', {
          ...current, revision: current.revision + 1, state: 'closed', updatedAt: at,
          errorCode: current.localStopConfirmedAt ? current.errorCode : 'result-unknown',
        }, current.revision);
      });
    }
  }
  stopped(sessionId: string): boolean { return this.connections.stopped(sessionId) && ![...this.pending.values()].some(value => value.sessionId === sessionId); }
  hasActivity(): boolean { return this.connections.sessions().length > 0 || this.pending.size > 0 || this.connections.hasProbes; }
  async close(): Promise<void> { await Promise.all([this.connections.closeProbes(), ...[...new Set([...this.connections.sessions(), ...[...this.pending.values()].map(value => value.sessionId)])].map(id => this.cancelSession(id))]); }
  private assertSnapshot(identity: McpOperationIdentity): void {
    const context = this.host.context(identity.sessionId, identity.commandId), service = this.repository.get('service', identity.serviceId), account = this.repository.get('account', identity.accountId);
    if (!service || service.revision !== identity.serviceRevision || service.configVersion !== identity.configVersion || !account || account.revision !== identity.accountRevision)
      throw new McpError('identity-changed', 'MCP 服务或账号已变化。');
    if (context.workingDirectory !== identity.workingDirectory) throw new McpError('identity-changed', 'MCP 执行目录已变化。');
    const active = this.connections.active(identity.sessionId).find(value => value.serviceId === identity.serviceId);
    new McpRules(this.repository).assert(identity, { ...context, accountId: active?.accountId ?? null, transportAllowed: this.host.transport(service, context) });
    if (callPolicy(this.repository, identity.serviceId, identity.toolId) === 'deny') throw new McpError('rule-denied', '工具调用策略已禁止。');
  }
  private connection(capability: Capability) {
    if (!capability.connectionId) throw new McpError('connection-failed', 'MCP 尚未建立本会话连接。');
    return this.connections.get(capability.connectionId, capability.identity.sessionId);
  }
  private async ensureConnection(capability: Capability, signal: AbortSignal, stale: string | null = null): Promise<string> {
    const identity = capability.identity, key = this.key(identity.sessionId, identity.serviceId);
    if (!capability.connectionId || capability.connectionId === stale) {
      if (signal.aborted) throw new McpError('cancelled', '本轮已停止。');
      let opening = this.opening.get(key);
      if (!opening || opening.controller.signal.aborted) {
        const controller = new AbortController();
        // 旧尝试清理完才释放会话连接槽；新调用不继承旧尝试的结果。
        const previous = opening?.promise;
        const promise = this.openConnection(identity, controller.signal, previous).finally(() => {
          if (this.opening.get(key)?.controller === controller) this.opening.delete(key);
        });
        opening = { controller, waiters: 0, promise };
        this.opening.set(key, opening);
      }
      capability.connectionId = await this.waitOpening(opening, signal);
    }
    return capability.connectionId;
  }
  private waitOpening(opening: Opening, signal: AbortSignal): Promise<string> {
    opening.waiters++;
    return new Promise((resolve, reject) => {
      const abort = () => {
        if (--opening.waiters === 0) opening.controller.abort();
        reject(new McpError('cancelled', '本轮已停止。'));
      };
      signal.addEventListener('abort', abort, { once: true });
      opening.promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
  }
  private async openConnection(identity: McpOperationIdentity, signal: AbortSignal, previous?: Promise<string>): Promise<string> {
    if (previous) await Promise.allSettled([previous]);
    if (signal.aborted) throw new McpError('cancelled', '本轮已停止。');
    const active = this.connections.active(identity.sessionId).find(value => value.serviceId === identity.serviceId);
    if (active?.accountId === identity.accountId) return active.connectionId;
    if (active) await this.connections.close(active.connectionId);
    else await this.connections.stopDisconnected(identity.serviceId, identity.sessionId);
    this.assertSnapshot(identity);
    try {
      const { connection } = await this.connections.connect(identity.serviceId, identity.accountId, { sessionId: identity.sessionId, host: identity.host }, signal);
      return connection.connectionId;
    } finally { this.connectionChanged(identity.serviceId); }
  }
  private result(value: unknown, tool: McpTool): { text: string; error: boolean } {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new McpError('unsupported-protocol', 'MCP 已返回，但结果格式无效；不要自动重试。');
    const result = value as Record<string, unknown>;
    if (!Array.isArray(result.content)) throw new McpError('unsupported-protocol', 'MCP 已返回，但缺少 content；不要自动重试。');
    if (tool.outputSchema && !result.isError) {
      try { validateMcpArguments(tool.outputSchema, result.structuredContent, { maxValueBytes: 256000, maxSchemaBytes: 256000 }); }
      catch { throw new McpError('unsupported-protocol', 'MCP 响应不符合当前输出 Schema。'); }
    }
    let unsupported = false;
    const parts = result.content.map(item => {
      if (!item || typeof item !== 'object' || item.type !== 'text' || typeof item.text !== 'string') { unsupported = true; return ''; }
      return item.text as string;
    });
    let text = parts.join('\n');
    if (result.structuredContent !== undefined) text += '\n' + mcpCanonical(result.structuredContent);
    if (unsupported) text += '\n[结果含当前不支持的非文本内容，未送入模型。]';
    if (text.length > 15000) text = text.slice(0, 15000) + '\n[内容已截断]';
    return { text, error: result.isError === true };
  }
  private all<K extends import('../modules/mcp/mcp.js').McpFactKind>(kind: K): import('../modules/mcp/mcp.js').McpFacts[K][] {
    const all: import('../modules/mcp/mcp.js').McpFacts[K][] = [];
    for (let offset = 0; ; offset += 100) { const page = this.repository.list(kind, { offset }); all.push(...page); if (page.length < 100) return all; }
  }
  private save(call: McpCall, expected: number): void { this.repository.commit(`mcp-call:${call.callId}:${call.revision}`, mcpFingerprint(call), this.now(), tx => tx.put('call', call, expected)); }
  private key(sessionId: string, id: string): string { return `${sessionId.length}:${sessionId}:${id}`; }
}
