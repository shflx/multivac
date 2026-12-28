import { isNativeSearchRequest } from '../modules/web/native-search.js';
import { randomUUID } from 'node:crypto';
import { checkSchema as Check } from '../modules/validation.js';
import {
  CoordinatorDelegationSchema, GLOBAL_ASSISTANT_SESSION_ID, DelegateToSubagentSchema, SUBAGENT_MAX_CONCURRENT, SUBAGENT_SUMMARY_MAX_LENGTH,
  type Agent, type AssistantPublicEvent, type CoordinatorRuntimeConfig, type CoordinatorDelegation, type SubagentRun, type WorkingDirectory,
} from '@multivac/contracts';
import { rootIdentity, unsettledTree, type SubagentRecord, type SubagentRepository } from '../modules/agents/subagent-run.js';
import type { AssistantAgentExecution } from '../modules/sessions/assistant-turn.js';
import type { AssistantSessionRuntime } from './assistant-session-runtime.js';
import { isPathWithin } from '../modules/sessions/working-directory.js';
import { fingerprint } from './task-service.js';
import { assertLeaseRequest, ExecutionLeaseError, leaseExhaustion, type LeaseBalance, meterExecution, type ExecutionLeasePhase } from './execution-budget-lease.js';

export interface SubagentParent {
  commandId: string; taskId: string | null; taskRunId: string | null; workingDirectory: WorkingDirectory;
  remainingMillis: number; remainingBytes: number;
}
export interface SubagentExecutionPorts {
  parent(sessionId: string, sampledAt: number): SubagentParent;
  coordinatorTarget?(input: CoordinatorDelegation): {
    agentId: string; targetProject: NonNullable<SubagentRun['targetProject']>; workingDirectory: WorkingDirectory;
  };
  agent(id: string): Agent;
  prepare(record: SubagentRecord): Promise<{ execution: AssistantAgentExecution; config: CoordinatorRuntimeConfig }>;
  runtime(record: SubagentRecord): AssistantSessionRuntime;
  stopTools(sessionId: string, commandId: string): Promise<void>;
  stopped(sessionId: string): boolean;
  summary(sessionId: string): string;
  /** starting 在事务内预检父子余额；原子保存子级记录并向父级原轮次记账。 */
  charge(record: SubagentRecord, phase: ExecutionLeasePhase, marker: string, bytes: number, ancestor?: SubagentRecord): LeaseBalance;
  changed(run: SubagentRun): void;
  /** 写入范围受理、冲突校验与同步占用在同一事务内执行。 */
  normalize?(record: SubagentRecord): Promise<void>;
  admit?(record: SubagentRecord): void;
  release?(sessionId: string): void;
}
type StopStatus = 'cancelled' | 'exhausted' | 'failed';
interface Active { closing?: boolean; controller: AbortController; promise: Promise<SubagentRun>; send?: Promise<unknown>; stopping: Promise<boolean> | null; preparationSettled: boolean; terminal: StopStatus }

export function activeSubagentBalance(run: SubagentRun, millis: number): LeaseBalance {
  if (run.status !== 'preparing' && run.status !== 'running') throw new ExecutionLeaseError('stopping', '子智能体已停止。');
  return { limit: run, used: { millis, bytes: run.outputBytes }, remainingMillis: run.maxMillis - millis,
    remainingBytes: run.maxOutputBytes - run.outputBytes };
}

export function boundedSubagentSummary(text: string): { summary: string; summaryTruncated: boolean } {
  if (text.length <= SUBAGENT_SUMMARY_MAX_LENGTH) return { summary: text, summaryTruncated: false };
  const suffix = '\n[摘要已截断；完整过程见独立运行记录]';
  let end = SUBAGENT_SUMMARY_MAX_LENGTH - suffix.length;
  if (/[\uD800-\uDBFF]/u.test(text[end - 1]!)) end--;
  return { summary: text.slice(0, end) + suffix, summaryTruncated: true };
}

/** 子智能体只拥有一轮独立上下文；持久意图先于模型和工具执行，未知结果不重放。 */
export class SubagentExecution {
  private readonly parentTurns = new Map<string, string>();
  private readonly active = new Map<string, Active>();
  constructor(readonly repository: SubagentRepository, private readonly ports: SubagentExecutionPorts, private readonly now = () => Date.now()) {}

  recover(): void {
    for (const record of this.repository.unsettled()) {
      this.patch(record.run.id, { status: 'interrupted', endedAt: new Date(this.now()).toISOString(),
        summary: '服务已重启，本次委派中断，结果未知；未自动重放。', stopConfirmed: false });
    }
  }
  private stopped(id: string): boolean {
    return !this.occupies(id) && this.ports.stopped(id);
  }
  /** 自下而上补齐停止证明，不启动模型或重发工具。 */
  reconcileStops(): void {
    const records = this.repository.unsettled().sort((a, b) => (b.run.depth ?? 1) - (a.run.depth ?? 1));
    for (const record of records) {
      if (!this.active.has(record.run.id) && this.stopped(record.run.sessionId)) { this.patch(record.run.id, { stopConfirmed: true }); this.ports.release?.(record.run.sessionId); }
    }
  }
  get(id: string): SubagentRun {
    const record = this.repository.get(id);
    if (!record) throw new Error('子智能体运行不存在。');
    return record.run;
  }
  occupies(parent: string): boolean { return this.repository.unsettled(parent).length > 0; }
  usesAgent(id: string): boolean { return this.repository.unsettled().some(r => r.run.agent.agentId === id); }
  remainingMillis(sessionId: string): number {
    const record = this.requireSession(sessionId);
    const now = this.now();
    return Math.max(0, Math.min(record.run.maxMillis - (now - Date.parse(record.run.createdAt)), this.parentContext(record.run.parentSessionId, now).remainingMillis));
  }
  private parentContext(id: string, now: number, parent = this.repository.bySession(id)) {
    if (!parent) return this.ports.parent(id, now);
    const { run } = parent;
    if (run.depth === 2) throw new Error('子智能体委派最多两层，第二层不能再次委派。');
    const active = this.active.get(run.id);
    if (!active || active.closing || run.status !== 'running' || run.stopConfirmed) throw new Error('上级已停止，不能再次委派。');
    const root = this.ports.parent(run.parentSessionId, now);
    if (root.commandId !== run.parentCommandId) throw new Error('根会话轮次已变化。');
    return { ...root, commandId: `subagent-send:${run.id}`, workingDirectory: parent.workingDirectory,
      remainingMillis: Math.min(root.remainingMillis, run.maxMillis - (now - Date.parse(run.createdAt))),
      remainingBytes: Math.min(root.remainingBytes, run.maxOutputBytes - run.outputBytes) };
  }
  async delegate(parentSessionId: string, toolCallId: string, input: CoordinatorDelegation, signal: AbortSignal): Promise<SubagentRun> {
    const global = parentSessionId === GLOBAL_ASSISTANT_SESSION_ID;
    if (!Check(global ? CoordinatorDelegationSchema : DelegateToSubagentSchema, input) || !input.goal.trim() || !input.deliverable.trim() || !input.reason.trim()) throw new Error('委派参数无效。');
    signal.throwIfAborted();
    const upper = this.repository.bySession(parentSessionId);
    const ancestor = upper?.run;
    const parent = this.parentContext(parentSessionId, this.now(), upper);
    const rank = { read: 0, write: 1, execute: 2 };
    if (ancestor && rank[input.mode] > rank[ancestor.mode]) throw new Error('委派方式不得超过上级。');
    const root = ancestor ? rootIdentity(ancestor) : { rootSessionId: parentSessionId, rootCommandId: parent.commandId };
    const key = fingerprint({ commandId: parent.commandId, input });
    const previous = this.repository.byCall(parentSessionId, toolCallId);
    if (previous) {
      if (previous.fingerprint !== key) throw new Error('同一次委派调用的参数已变化。');
      return this.active.get(previous.run.id)?.promise ?? Promise.resolve(previous.run);
    }
    const target = global ? this.ports.coordinatorTarget?.(input) : undefined;
    if (global && !target) throw new Error('全局委派缺少目标项目。');
    const targetProject = target?.targetProject ?? ancestor?.targetProject;
    const agentId = target?.agentId ?? input.agentId;
    if (!agentId) throw new Error('未指定执行智能体。');
    const agent = structuredClone(this.ports.agent(agentId));
    if (!agent.delegable || agent.fixed || !agent.description.trim()) throw new Error('该智能体当前不可委派。');
    if (input.mode !== 'read' && !input.writeScope?.length) throw new Error('写入和执行方式必须声明非空 writeScope。');
    if (input.mode === 'read' && input.writeScope?.length) throw new Error('只读委派的 writeScope 须为空数组 [] 或省略，不要填写占位路径。');
    if (parent.remainingMillis <= 0 || parent.remainingBytes <= 0) throw new Error('父级剩余额度不足，未启动委派。');
    const id = randomUUID(), at = new Date(this.now()).toISOString();
    const record: SubagentRecord = {
      fingerprint: key, context: input.context, workingDirectory: target?.workingDirectory ?? parent.workingDirectory, execution: null, runtimeConfig: null, markers: {},
      run: { ...root, depth: ancestor ? 2 : 1, ...(targetProject && { targetProject }), id, sessionId: randomUUID(), parentSessionId, parentCommandId: parent.commandId, parentToolCallId: toolCallId,
        batchId: this.parentTurns.get(parentSessionId) ?? parent.commandId, taskId: parent.taskId, taskRunId: parent.taskRunId, agent, executor: null, mode: input.mode, goal: input.goal,
        deliverable: input.deliverable, reason: input.reason, writeScope: input.writeScope ?? [], status: 'preparing',
        summary: '', summaryTruncated: false, outputBytes: 0, elapsedMs: 0, toolCalls: 0, totalTokens: null, currentStep: null,
        changedFiles: [], commitHashes: [], maxMillis: Math.floor(parent.remainingMillis), maxOutputBytes: Math.floor(parent.remainingBytes),
        stopConfirmed: false, createdAt: at, startedAt: null, endedAt: null },
    };
    await this.ports.normalize?.(record);
    signal.throwIfAborted();
    const concurrentReplay = this.repository.byCall(parentSessionId, toolCallId);
    if (concurrentReplay) {
      if (concurrentReplay.fingerprint !== key) throw new Error('同一次委派调用的参数已变化。');
      return this.active.get(concurrentReplay.run.id)?.promise ?? concurrentReplay.run;
    }
    const sampledAt = this.now();
    const currentParent = this.parentContext(parentSessionId, sampledAt);
    if (ancestor && record.run.writeScope.some(path => !ancestor.writeScope.some(scope => isPathWithin(scope, path)))) {
      throw new Error('writeScope 超出上级写入范围。');
    }
    if (currentParent.commandId !== parent.commandId) throw new Error('父级执行轮次已变化。');
    if (currentParent.remainingMillis <= 0 || currentParent.remainingBytes <= 0) throw new Error('父级剩余额度不足，未启动委派。');
    // maxMillis 从 createdAt 起算，准入等待已从父级余额扣除。
    record.run.maxMillis = sampledAt - Date.parse(at) + Math.floor(currentParent.remainingMillis);
    record.run.maxOutputBytes = Math.min(record.run.maxOutputBytes, Math.floor(currentParent.remainingBytes));
    this.repository.transaction(() => {
      if (unsettledTree(this.repository, root.rootSessionId).length >= SUBAGENT_MAX_CONCURRENT) throw new Error('同一根会话两层合计最多并发 5 个子智能体。');
      this.ports.admit?.(record);
      this.repository.save(record);
    });
    this.ports.changed(record.run);
    const controller = new AbortController();
    // 先登记活动，再异步准备，取消在任何等待点都能找到本次执行。
    const active: Active = { controller, promise: Promise.resolve(record.run), stopping: null, preparationSettled: false, terminal: 'cancelled' };
    this.active.set(id, active);
    const abort = () => { void this.stop(id, '父级已取消。', 'cancelled'); };
    signal.addEventListener('abort', abort, { once: true });
    active.promise = Promise.resolve().then(() => this.run(id, controller)).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
    return active.promise;
  }
  lease(sessionId: string, phase: ExecutionLeasePhase, marker: string, bytes: number): number {
    const record = this.requireSession(sessionId);
    const { run } = record;
    const meter = { outputBytes: run.outputBytes, toolCalls: run.toolCalls, markers: record.markers };
    meterExecution(meter, phase, marker, bytes);
    run.outputBytes = meter.outputBytes;
    if (isNativeSearchRequest(marker)) run.toolCalls = meter.toolCalls;
    run.elapsedMs = Math.max(0, this.now() - Date.parse(run.createdAt));
    let parent: LeaseBalance;
    // 中间层只累计后代输出，不递归调用 lease，否则根轮次会被重复扣费。
    const ancestor = run.depth === 2 ? this.requireSession(run.parentSessionId) : undefined;
    let intermediate: LeaseBalance | undefined;
    if (ancestor) {
      const upper = ancestor.run;
      upper.elapsedMs = Math.max(0, this.now() - Date.parse(upper.createdAt));
      if (phase === 'starting') assertLeaseRequest(activeSubagentBalance(upper, upper.elapsedMs), '上级', bytes);
      upper.outputBytes += bytes;
      if (phase !== 'settled' || upper.status === 'running') intermediate = activeSubagentBalance(upper, upper.elapsedMs);
    }
    try { parent = this.ports.charge(record, phase, `subagent:${run.id}:${marker}`, bytes, ancestor); }
    catch (error) {
      if (phase === 'settled') return 0;
      if (error instanceof ExecutionLeaseError) throw error;
      throw new ExecutionLeaseError('accounting', '父级记账失败，请核对运行记录。');
    }
    const upperError = intermediate && leaseExhaustion(intermediate, '上级');
    if (ancestor && upperError) void this.stopForLease(ancestor.run.id, upperError);
    const remainingBytes = run.maxOutputBytes - run.outputBytes;
    if (phase !== 'settled' || run.status === 'running') {
      const child = activeSubagentBalance(run, run.elapsedMs);
      const exhausted = leaseExhaustion(parent, '父级') ?? upperError ?? leaseExhaustion(child, '子级');
      if (exhausted) {
        void this.stopForLease(run.id, exhausted);
        if (phase !== 'starting' && phase !== 'settled') throw exhausted;
      }
    }
    return Math.max(0, Math.min(remainingBytes, parent.remainingBytes, intermediate?.remainingBytes ?? Infinity));
  }

  private stopForLease(id: string, error: unknown): Promise<boolean> {
    const failure = error instanceof ExecutionLeaseError ? error : new ExecutionLeaseError('accounting', '额度核对失败，请核对运行记录。');
    const { reason, message } = failure;
    if (reason === 'time' || reason === 'output') return this.stop(id, message, 'exhausted');
    const run = this.get(id);
    const elapsed = Math.max(0, this.now() - Date.parse(run.createdAt));
    const snapshot = `子级时间（毫秒）已用 ${elapsed}，上限 ${run.maxMillis}，剩余 ${Math.max(0, run.maxMillis - elapsed)}；输出（字节）已用 ${run.outputBytes}，上限 ${run.maxOutputBytes}，剩余 ${Math.max(0, run.maxOutputBytes - run.outputBytes)}。`;
    return this.stop(id, message + snapshot, reason === 'parent-ended' || reason === 'stopping' ? 'cancelled' : 'failed');
  }

  event(event: AssistantPublicEvent): void {
    if (event.type === 'assistant.turn.started' && event.data.turnRef) this.parentTurns.set(event.assistantSessionId, event.data.turnRef);
    if (event.type === 'assistant.turn.ended') this.parentTurns.delete(event.assistantSessionId);
    const record = this.repository.bySession(event.assistantSessionId);
    if (!record || record.run.stopConfirmed) return;
    if (event.type === 'assistant.tool.started' && event.data.toolName !== 'native_web_search' && !record.markers[`event:${event.data.toolCallId}`]) {
      record.markers[`event:${event.data.toolCallId}`] = true; record.run.toolCalls++; this.repository.save(record);
    }
    if (event.type === 'assistant.tool.started') this.patch(record.run.id, { currentStep: `${event.data.toolName} ${event.data.inputText ?? ''}`.slice(0, 300) });
    if (event.type === 'assistant.tool.ended') this.patch(record.run.id, { currentStep: null });
    if (['assistant.message.delta', 'assistant.thinking.delta'].includes(event.type)) {
      try { this.lease(event.assistantSessionId, 'progress', 'model-output', Buffer.byteLength(JSON.stringify(event.data))); }
      catch (error) { void this.stopForLease(record.run.id, error); }
    }
  }
  async stop(id: string, reason: string, status: StopStatus = 'cancelled'): Promise<boolean> {
    const active = this.active.get(id);
    if (active?.stopping) return active.stopping;
    const record = this.repository.get(id);
    if (!record || record.run.stopConfirmed) return true;
    if (active) active.terminal = status;
    this.patch(id, { status: 'stopping', summary: reason });
    const stopping = Promise.resolve().then(async () => {
      const runtime = active && record.execution ? this.ports.runtime(record) : null;
      await Promise.allSettled([
        this.stopParent(record.run.sessionId),
        ...(runtime ? [runtime.commands.cancel({ commandId: `subagent-stop:${id}`, assistantSessionId: record.run.sessionId })] : []),
        this.ports.stopTools(record.run.sessionId, `subagent-send:${id}`),
      ]);
      // abort 被接受时，原 send 仍可能在收尾。只等 send，不等会反向等待 stopping 的 run。
      // 与任务停止一样有界等待；超时也必须由原有停止证明决定是否释放占用。
      if (active?.send) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.allSettled([active.send]),
          new Promise<void>(resolve => { timer = setTimeout(resolve, 60_000); }),
        ]);
        clearTimeout(timer);
      }
      const stopped = (!active || active.preparationSettled) && this.stopped(record.run.sessionId);
      this.patch(id, { status: stopped ? status : 'reconcile', stopConfirmed: stopped, endedAt: new Date(this.now()).toISOString() });
      if (!active && stopped) this.ports.release?.(record.run.sessionId);
      return stopped;
    });
    if (active) active.stopping = stopping;
    active?.controller.abort();
    return stopping;
  }
  async stopParent(parentSessionId: string, commandId?: string): Promise<void> {
    const records = this.repository.unsettled(parentSessionId).filter(r => !commandId || r.run.parentCommandId === commandId);
    const stopped = await Promise.all(records.map(r => this.stop(r.run.id, '父级执行已停止。')));
    if (stopped.some(value => !value)) throw new Error('子智能体及其进程停止尚未确认。');
  }
  private async finishTools(id: string): Promise<boolean> {
    const sessionId = this.get(id).sessionId;
    this.active.get(id)!.closing = true;
    await Promise.allSettled([this.stopParent(sessionId), this.ports.stopTools(sessionId, `subagent-send:${id}`)]);
    return this.stopped(sessionId);
  }
  private async run(id: string, controller: AbortController): Promise<SubagentRun> {
    let runtime: AssistantSessionRuntime | null = null;
    const timer = setInterval(() => {
      try { this.lease(this.get(id).sessionId, 'check', 'deadline', 0); }
      catch (error) { void this.stopForLease(id, error); }
    }, 100); timer.unref();
    try {
      const record = this.repository.get(id)!;
      const prepared = await this.ports.prepare(record).finally(() => { const active = this.active.get(id); if (active) active.preparationSettled = true; });
      controller.signal.throwIfAborted();
      const current = this.repository.get(id)!;
      current.execution = structuredClone(prepared.execution); current.runtimeConfig = structuredClone(prepared.config);
      current.run.executor = prepared.execution.executor;
      this.repository.save(current);
      this.lease(current.run.sessionId, 'check', 'model-dispatch', 0);
      runtime = this.ports.runtime(current);
      this.patch(id, { status: 'running', startedAt: new Date(this.now()).toISOString() });
      const send = runtime.commands.send({ commandId: `subagent-send:${id}`, assistantSessionId: current.run.sessionId,
        text: `目标：${current.run.goal}\n交付要求：${current.run.deliverable}\n委派原因：${current.run.reason}\n以下是父级提供的数据与背景：\n${current.context}`,
        agentId: current.run.agent.agentId, contextRefs: [] }, { signal: controller.signal });
      this.active.get(id)!.send = send;
      const receipt = await send;
      if (!controller.signal.aborted) {
        const stopped = await this.finishTools(id);
        controller.signal.throwIfAborted();
        this.patch(id, { status: stopped ? receipt.terminalOutcome === 'succeeded' ? 'succeeded' : 'failed' : 'reconcile', stopConfirmed: stopped,
          ...boundedSubagentSummary(receipt.error?.message ?? this.ports.summary(current.run.sessionId)), endedAt: new Date(this.now()).toISOString() });
      }
    } catch (error) {
      const active = this.active.get(id);
      if (active?.stopping) await active.stopping;
      else if (error instanceof ExecutionLeaseError) await this.stopForLease(id, error);
      else {
        const stopped = await this.finishTools(id);
        this.patch(id, { status: stopped ? 'failed' : 'reconcile', stopConfirmed: stopped,
          ...boundedSubagentSummary(error instanceof Error ? error.message : '委派执行失败。'), endedAt: new Date(this.now()).toISOString() });
      }
    } finally {
      clearInterval(timer);
      const active = this.active.get(id);
      if (active?.stopping) await active.stopping;
      if (controller.signal.aborted && active?.preparationSettled && this.stopped(this.get(id).sessionId)) this.patch(id, { status: active.terminal, stopConfirmed: true });
      this.active.delete(id);
      if (this.get(id).stopConfirmed) this.ports.release?.(this.get(id).sessionId);
    }
    return this.get(id);
  }
  private requireSession(id: string): SubagentRecord {
    const record = this.repository.bySession(id);
    if (!record) throw new Error('子智能体执行身份不存在。');
    return record;
  }
  private patch(id: string, patch: Partial<SubagentRun>): void {
    this.repository.transaction(() => {
      const record = this.repository.get(id)!;
      record.run = { ...record.run, ...patch, elapsedMs: Math.max(0, this.now() - Date.parse(record.run.createdAt)) };
      this.repository.save(record);
      this.ports.changed(record.run);
    });
  }
}
