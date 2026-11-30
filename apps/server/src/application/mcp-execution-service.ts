import type { McpCall, McpCatalog, McpEffect, McpJson, McpOperationIdentity, McpService, McpTool } from '@multivac/contracts';
import { McpAuthorizationService, type McpOperationPolicy } from './mcp-authorization-service.js';
import { McpConnections } from '../modules/mcp/connections.js';
import { McpRules, type McpRuleContext } from '../modules/mcp/rules.js';
import { McpError, mcpCanonical, mcpFingerprint, type McpRepository } from '../modules/mcp/mcp.js';
import { McpCallFailure, mcpCallErrorCode, type McpCallStage } from '../modules/mcp/call-failure.js';
import { validateMcpArguments } from '../modules/mcp/arguments.js';

export interface McpExecutionHost {
  context(sessionId: string, commandId: string | null, phase?: 'prepare'): McpRuleContext & { workingDirectory: string };
  transport(service: McpService, context: ReturnType<McpExecutionHost['context']>): boolean;
  lease(sessionId: string, phase: 'starting' | 'settled' | 'progress', marker: string, bytes: number): number;
  redactor(accountId: string, revision: number): Promise<(text: string) => string>;
}
interface Capability { capabilityId: string; identity: McpOperationIdentity; tool: McpTool; connectionId: string | null; preferred: boolean }

const ALL_EFFECTS: McpEffect[] = ['read', 'local-write', 'external-write', 'data-transfer'];
/** 效果未知时无法判断是否越界，只有上限覆盖全部效果的宿主（工作会话）才允许首次调用时确认。 */
const coversAllEffects = (ceiling: readonly McpEffect[]) => ALL_EFFECTS.every(effect => ceiling.includes(effect));

/** 公共工具端口；两个 harness 均只依赖同一个发现/调用入口，不取得授权决定方法。 */
export class McpExecutionService implements McpOperationPolicy {
  private readonly turns = new Map<string, Capability[]>();
  private readonly opening = new Map<string, Promise<string>>();
  private readonly pending = new Map<string, { sessionId: string; fingerprint: string; controller: AbortController; promise: Promise<McpCall> }>();
  readonly authorizations: McpAuthorizationService;
  constructor(private readonly repository: McpRepository, readonly connections: McpConnections, private readonly host: McpExecutionHost,
    changed: (id: string) => void = () => {}, private readonly now = () => new Date().toISOString()) {
    this.authorizations = new McpAuthorizationService(repository, this, changed);
  }
  /** 发送时固定已发现的配置/账号/目录/工具及规则，之后目录刷新不得替换本轮身份。 */
  prepare(sessionId: string, commandId: string): void {
    const key = this.key(sessionId, commandId);
    if (this.turns.has(key)) return;
    const context = this.host.context(sessionId, commandId, 'prepare'), capabilities: Capability[] = [];
    for (const service of this.all('service')) {
      const active = this.connections.active(sessionId).filter(connection => connection.serviceId === service.serviceId);
      const actual = { ...context, accountId: active.length === 1 ? active[0]!.accountId : null, transportAllowed: this.host.transport(service, context) };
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
        try {
          // 未分类的工具只在宿主与智能体上限覆盖全部效果时进入候选，首次调用时由用户确认效果。
          const effects = this.classifiedOrNull(identity, catalog);
          if (!effects && !coversAllEffects(effective.effectCeiling)) continue;
          new McpRules(this.repository).assert(identity, actual, effects ?? []);
          capabilities.push({ capabilityId: mcpFingerprint(identity), identity, tool, preferred: effective.preferred, connectionId: active.find(value => value.accountId === account.accountId)?.connectionId ?? null });
        } catch (error) { if (!(error instanceof McpError)) throw error; }
      }
    }
    this.turns.set(key, capabilities.sort((a, b) => Number(b.preferred) - Number(a.preferred) || a.tool.name.localeCompare(b.tool.name) || a.tool.toolId.localeCompare(b.tool.toolId)));
  }
  list(sessionId: string, commandId: string | null) {
    const capabilities = commandId ? this.turns.get(this.key(sessionId, commandId)) ?? [] : [];
    return capabilities.flatMap(value => {
      try {
        const effects = this.effectsForCall(value.identity); this.assertSnapshot(value.identity, effects ?? []);
        if (value.connectionId) this.connection(value);
        return [{ capabilityId: value.capabilityId, serviceId: value.identity.serviceId, toolId: value.tool.toolId, preferred: value.preferred,
          name: value.tool.name, description: value.tool.description, inputSchema: value.tool.inputSchema, definitionVersion: value.identity.definitionVersion,
          catalogVersion: value.identity.catalogVersion, effects: effects ?? '首次调用时由用户确认', ruleVersions: value.identity.ruleVersions }];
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
    const promise = this.perform(sessionId, commandId, toolCallId, capabilityId, args, AbortSignal.any([signal, controller.signal])).finally(() => this.pending.delete(id));
    this.pending.set(id, { sessionId, fingerprint, controller, promise });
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
      const callId = mcpFingerprint([sessionId, toolCallId]), fingerprint = mcpFingerprint(args);
      stage = 'registration';
      const old = this.repository.get('call', callId);
      if (old) return await this.readReplay(old, commandId, capability, fingerprint, signal);
      if (signal.aborted) throw new McpError('cancelled', '本轮已停止。');
      stage = 'validation';
      if (!capability) throw new McpError('identity-changed', 'MCP 本轮能力不存在。');
      const identity = { ...capability.identity, toolCallId };
      this.assertSnapshot(identity, this.effectsForCall(identity) ?? []);
      validateMcpArguments(capability.tool.inputSchema, args);
      // 建连只使用用户已选择的账号与宿主隔离，尚未发送 tools/call。
      stage = 'connection';
      await this.ensureConnection(capability, signal);
      stage = 'authorization';
      const request = await this.authorizations.request(identity, args);
      stage = 'registration';
      const prepared: McpCall = { callId, revision: 1, identity, argumentsFingerprint: fingerprint, authorizationId: request.requestId,
        state: 'prepared', errorCode: null, startedAt: null, finishedAt: null, resultRef: null, resultText: null };
      this.save(prepared, 0);
      call = prepared;
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      stage = 'authorization';
      const decision = await this.authorizations.wait(request.requestId, controller.signal);
      if (controller.signal.aborted) throw new McpError('cancelled', '本轮已停止。');
      if (decision.status !== 'allowed') throw new McpError('authorization-invalid', '本次许可未生效。');
      stage = 'pre-send';
      await this.authorizations.authorize(request.requestId, identity, args);
      if (controller.signal.aborted) throw new McpError('cancelled', '本轮已停止。');
      const redact = await this.host.redactor(identity.accountId, identity.accountRevision);
      const result = await this.connection(capability).client.rpc('tools/call', { name: capability.tool.name, arguments: args }, controller.signal, () => {
        // 凭据和传输准备可能等待，真正发送前同步复核并记录发送意图。
        this.authorizations.assertAuthorized(request.requestId, identity, args);
        this.assertSnapshot(identity, this.classified(identity));
        if (controller.signal.aborted) throw new McpError('cancelled', '本轮已停止。');
        this.host.lease(sessionId, 'starting', callId, Buffer.byteLength(mcpCanonical(args)));
        leased = true;
        const running: McpCall = { ...prepared, revision: prepared.revision + 1, state: 'running', startedAt: this.now() };
        this.save(running, prepared.revision);
        call = running;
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
      await this.authorizations.authorize(request.requestId, identity, args);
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
    return this.readReplay(call, commandId, capability, mcpFingerprint(args), signal);
  }
  private async readReplay(call: McpCall, commandId: string | null, capability: Capability | null | undefined, fingerprint: string, signal: AbortSignal): Promise<McpCall> {
    const requestState = call.resultRef ? 'result-recorded' : call.startedAt || ['running', 'cancel-requested', 'unknown'].includes(call.state) ? 'result-unknown' : 'not-sent';
    if (call.argumentsFingerprint !== fingerprint)
      throw new McpCallFailure('conflict', 'replay', requestState, call.callId);
    if (!capability || call.identity.commandId !== commandId || mcpCanonical(call.identity) !== mcpCanonical({ ...capability.identity, toolCallId: call.identity.toolCallId }))
      throw new McpCallFailure('identity-changed', 'replay', requestState, call.callId);
    if (!call.resultRef || !call.authorizationId)
      throw new McpCallFailure(call.errorCode ?? 'result-unknown', 'replay', requestState, call.callId);
    try {
      const request = this.authorizations.get(call.authorizationId);
      this.authorizations.assertAuthorized(call.authorizationId, call.identity, request.arguments);
      this.assertSnapshot(call.identity, this.classified(call.identity));
      if (signal.aborted) throw new McpError('cancelled', '本轮已停止。');
    } catch (error) {
      throw new McpCallFailure(mcpCallErrorCode(error, 'result-unknown'), 'delivery', 'result-recorded', call.callId);
    }
    return call;
  }
  async verify(identity: McpOperationIdentity, _args: Record<string, McpJson>, effects: McpEffect[]): Promise<void> {
    const capability = this.turns.get(this.key(identity.sessionId, identity.commandId))?.find(value => value.identity.toolId === identity.toolId && value.identity.accountId === identity.accountId);
    if (!capability) throw new McpError('identity-changed', 'MCP 本轮能力快照已失效。');
    this.assertSnapshot(identity, effects);
    await this.connections.refresh(this.connection(capability).connection.connectionId, identity.sessionId);
    this.catalog(identity); this.assertSnapshot(identity, effects);
  }
  allowsUnclassified(identity: McpOperationIdentity): boolean {
    const context = this.host.context(identity.sessionId, identity.commandId), service = this.repository.get('service', identity.serviceId);
    if (!service) return false;
    const effective = new McpRules(this.repository).resolve(identity.serviceId, { ...context, accountId: identity.accountId, transportAllowed: this.host.transport(service, context) });
    return effective.available && coversAllEffects(effective.effectCeiling);
  }
  userIdentity(sessionId: string, connectionId: string, toolId: string): McpOperationIdentity {
    const { connection, catalog } = this.connections.get(connectionId, sessionId), context = this.host.context(sessionId, null);
    const service = this.repository.get('service', connection.serviceId)!, tool = catalog.tools.find(value => value.toolId === toolId);
    if (!tool) throw new McpError('not-found', 'MCP 工具不存在。', 404);
    return { serviceId: service.serviceId, serviceRevision: service.revision, configVersion: service.configVersion, accountId: connection.accountId,
      accountRevision: connection.accountRevision, catalogVersion: catalog.version, toolId, definitionVersion: tool.definitionVersion,
      sessionId, projectId: context.projectId, workingDirectory: context.workingDirectory, commandId: 'management', toolCallId: 'classification',
      taskId: context.taskId, runId: context.runId, agentId: context.agentId, host: context.host, ruleVersions: [] };
  }
  catalog(identity: McpOperationIdentity): McpCatalog {
    if (identity.commandId === 'management') {
      const active = this.connections.active(identity.sessionId).filter(value => value.serviceId === identity.serviceId && value.accountId === identity.accountId);
      if (active.length === 1) return this.connections.get(active[0]!.connectionId, identity.sessionId).catalog;
    }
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
    await Promise.allSettled(pending.map(call => call.promise));
    await this.connections.closeSession(sessionId);
    for (const key of this.turns.keys()) if (key.startsWith(this.key(sessionId, ''))) this.turns.delete(key);
  }
  recover(): void {
    this.authorizations.invalidatePending();
    for (const call of this.all('call')) if (['prepared', 'running', 'cancel-requested'].includes(call.state))
      this.save({ ...call, revision: call.revision + 1, state: call.state === 'prepared' ? 'cancelled' : 'unknown', errorCode: 'result-unknown', finishedAt: this.now() }, call.revision);
    for (const connection of this.all('connection')) if (!['closed', 'failed', 'disconnected'].includes(connection.state)) {
      const failed = { ...connection, revision: connection.revision + 1, state: 'failed' as const, errorCode: 'result-unknown' as const, updatedAt: this.now() };
      this.repository.commit(`connection-recovery:${connection.connectionId}:${failed.revision}`, mcpFingerprint(failed), this.now(), tx => tx.put('connection', failed, connection.revision));
    }
  }
  stopped(sessionId: string): boolean { return this.connections.stopped(sessionId) && ![...this.pending.values()].some(value => value.sessionId === sessionId); }
  hasActivity(): boolean { return this.connections.sessions().length > 0 || this.pending.size > 0; }
  async close(): Promise<void> { await Promise.all([...new Set([...this.connections.sessions(), ...[...this.pending.values()].map(value => value.sessionId)])].map(id => this.cancelSession(id))); }
  private assertSnapshot(identity: McpOperationIdentity, effects: McpEffect[]): void {
    const context = this.host.context(identity.sessionId, identity.commandId), service = this.repository.get('service', identity.serviceId), account = this.repository.get('account', identity.accountId);
    if (!service || service.revision !== identity.serviceRevision || service.configVersion !== identity.configVersion || !account || account.revision !== identity.accountRevision)
      throw new McpError('identity-changed', 'MCP 服务或账号已变化。');
    if (context.workingDirectory !== identity.workingDirectory) throw new McpError('identity-changed', 'MCP 执行目录已变化。');
    new McpRules(this.repository).assert(identity, { ...context, accountId: identity.accountId, transportAllowed: this.host.transport(service, context) }, effects);
  }
  private connection(capability: Capability) {
    if (!capability.connectionId) throw new McpError('connection-failed', 'MCP 尚未建立本会话连接。');
    return this.connections.get(capability.connectionId, capability.identity.sessionId);
  }
  private async ensureConnection(capability: Capability, signal: AbortSignal): Promise<void> {
    if (capability.connectionId) { this.connection(capability); return; }
    const identity = capability.identity, key = this.key(identity.sessionId, identity.serviceId);
    let opening = this.opening.get(key);
    if (!opening) {
      opening = this.connections.connect(identity.serviceId, identity.accountId, { sessionId: identity.sessionId, host: identity.host }, signal).then(value => value.connection.connectionId);
      this.opening.set(key, opening);
    }
    try {
      const connectionId = await opening;
      for (const candidates of this.turns.values()) for (const value of candidates) if (value.identity.sessionId === identity.sessionId && value.identity.serviceId === identity.serviceId && value.identity.accountId === identity.accountId) value.connectionId = connectionId;
      if (this.connection(capability).catalog.version !== identity.catalogVersion) throw new McpError('catalog-changed', '连接后的目录版本已变化，请重新发现并发送。');
    } finally { this.opening.delete(key); }
  }
  private classifiedOrNull(identity: McpOperationIdentity, catalog?: McpCatalog): McpEffect[] | null {
    try { return this.classified(identity, catalog); }
    catch (error) { if (error instanceof McpError && error.code === 'classification-required') return null; throw error; }
  }
  /** 调用前的效果：已分类返回分类；未分类且宿主允许首次确认时返回 null；否则按缺少分类拒绝。 */
  private effectsForCall(identity: McpOperationIdentity): McpEffect[] | null {
    const effects = this.classifiedOrNull(identity);
    if (effects || this.allowsUnclassified(identity)) return effects;
    throw new McpError('classification-required', '工具需要用户确认效果。');
  }
  private classified(identity: McpOperationIdentity, catalog?: McpCatalog): McpEffect[] {
    // 发送时允许读取已经固定的目录；真实调用与许可始终通过活跃连接的 identity 校验。
    const classifications = this.all('classification').filter(value => !value.revokedAt && value.serviceId === identity.serviceId && value.accountId === identity.accountId
      && value.accountRevision === identity.accountRevision && value.configVersion === identity.configVersion && value.catalogVersion === (catalog?.version ?? identity.catalogVersion)
      && value.toolId === identity.toolId && value.definitionVersion === identity.definitionVersion);
    if (!classifications.length) throw new McpError('classification-required', '工具需要用户确认效果。');
    const effects = new Set(classifications.flatMap(value => value.effects));
    if (this.repository.get('service', identity.serviceId)?.transport.kind === 'streamable-http') effects.add('data-transfer');
    return [...effects].sort();
  }
  private result(value: unknown, tool: McpTool): { text: string; error: boolean } {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new McpError('unsupported-protocol', 'MCP 已返回，但结果格式无效；不要自动重试。');
    const result = value as Record<string, unknown>;
    if (!Array.isArray(result.content)) throw new McpError('unsupported-protocol', 'MCP 已返回，但缺少 content；不要自动重试。');
    if (tool.outputSchema && !result.isError) {
      try { validateMcpArguments(tool.outputSchema, result.structuredContent); }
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
