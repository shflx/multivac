import type { ProtectedTranscriptStore } from '../../modules/notes/protected-transcript.js';
import { managedBashTool, type BashExecutionPort } from './managed-bash-tool.js';
import { checkSchema as Check } from '../../modules/validation.js';
import { randomUUID } from 'node:crypto';
import type { CoordinatorImage } from '../../modules/sessions/coordinator-adapter.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  COORDINATOR_EVENT_FIXTURES,
  type AssistantMessageView,
  type CoordinatorActionAccepted,
  type CoordinatorAdapterEvent,
  type CoordinatorEventListener,
  type CoordinatorModelConfig,
  type CoordinatorModelState,
  type CoordinatorModelUpdate,
  type CoordinatorQuote,
  type CoordinatorSkill,
  type CoordinatorResult,
  type CoordinatorRunResult,
  type CoordinatorRuntimeConfig,
  type CoordinatorSessionBinding,
  type CoordinatorSessionContext,
  type CoordinatorSessionReady,
  type CoordinatorThinkingLevel,
  type WorkingDirectory,
} from '@multivac/contracts';
import type { InternalToolOutcome } from '../../modules/internal-tools/internal-tool.js';
import type {
  ContinueCoordinatorSessionInput,
  CoordinatorAdapter,
  CoordinatorHistorySnapshot,
  CoordinatorInternalTools,
  CoordinatorPromptContext,
  CoordinatorServerNotice,
  CoordinatorToolAuthorizationDecision,
  CoordinatorToolAuthorizer,
  CoordinatorProjectFileScope,
  CreateCoordinatorSessionInput,
  CoordinatorSessionRecoveryIdentity,
} from '../../modules/sessions/coordinator-adapter.js';
import { FAKE_REASONING_LEVELS } from './fake-model-settings-catalog.js';
import { toolInputText } from './pi-event-mapper.js';
import { internalToolBoundary } from './pi-internal-tools.js';
import { COORDINATOR_TOOL_ALLOWLIST } from './pi-session-factory.js';
import { judgeToolCall } from './pi-tool-boundary.js';

/**
 * 夹具场景之外，outsideWrite / outsideRead 模拟一次越界写入或读取，走真实的目录边界判定与授权决定
 * （含记住的授权）；internalTools 按消息中的脚本调用全局 Multivac 的内部工具，走真实的注册表、边界与服务；
 * serverNotice 把这一轮随发送收到的服务端通知（提议的结果）原样写进回复，用来观察通知是否送达。
 */
type FakePromptScenario =
  keyof typeof COORDINATOR_EVENT_FIXTURES | 'outsideWrite' | 'outsideRead' | 'internalTools' | 'serverNotice' | 'dailyContext' | 'bash' | 'steerTools';

/** 消息中按脚本调用的一次内部工具。 */
export interface ScriptedInternalToolCall {
  toolName: string;
  /** 显式给出时使用这个 toolCallId（同一 id 再次调用即重放）；缺省随机生成。 */
  toolCallId?: string;
  args: unknown;
}

const SCRIPTED_INTERNAL_TOOL_CALL = /内部工具：\s*([A-Za-z0-9_]+)(?:#([A-Za-z0-9._:-]+))?[ \t]*(.*)$/u;

/**
 * 解析消息中的内部工具脚本：每行一次调用，写作“内部工具：<名称>[#<toolCallId>] [JSON 参数]”。
 * 参数缺省为 {}；不是合法 JSON 时原样作为字符串交给参数校验（用于验证校验失败的说明）。
 */
export function parseScriptedInternalToolCalls(text: string): ScriptedInternalToolCall[] {
  return text.split('\n').flatMap((line) => {
    const match = SCRIPTED_INTERNAL_TOOL_CALL.exec(line);
    if (!match) return [];
    const raw = match[3]!.trim();
    let args: unknown = {};
    if (raw) {
      try {
        args = JSON.parse(raw);
      } catch {
        args = raw;
      }
    }
    return [{ toolName: match[1]!, ...(match[2] ? { toolCallId: match[2] } : {}), args }];
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface FakeStreamingTestOptions {
  responseText?: string;
  terminalHistory?: 'persist' | 'omit';
  simulateFollowUps?: boolean;
}

interface FakeStreamingMessage {
  messageId: string;
  partialText: string;
  promptNumber: number;
  terminalHistory: 'persist' | 'omit';
  followUps: string[] | null;
}

interface FakeSteer {
  text: string;
  imageIds: string[];
}

interface FakeSessionState {
  turnBaseModel?: CoordinatorModelConfig;
  readingContext?: Extract<CoordinatorSessionContext, { kind: 'reading' }>;
  noteContext?: Extract<CoordinatorSessionContext, { kind: 'note' }>;
  binding: CoordinatorSessionBinding;
  config: CoordinatorRuntimeConfig;
  model: CoordinatorModelConfig;
  sequence: number;
  sourceInstanceId: string;
  listeners: Set<CoordinatorEventListener>;
  history: AssistantMessageView[];
  /** 新建的会话从空历史开始；恢复的会话带 fixture 历史，便于验证分页与恢复。 */
  seededHistory: boolean;
  streaming: boolean;
  aborted: boolean;
  promptNumber: number;
  generation: number;
  activeStreamingMessage: FakeStreamingMessage | undefined;
  /** 创建或恢复时传入的工作目录；越界写入场景据此判定目录边界。 */
  workingDirectory: WorkingDirectory;
  /** 本轮授权等待的中止信号来源；abort 与测试重置时中止，等价于 Pi 本轮的 signal。 */
  authorizationAbort: AbortController | undefined;
  /** 有工具交付点的场景运行中收到、尚未交付的调整。 */
  queuedSteers?: FakeSteer[] | undefined;
  /** 创建或恢复时注入的内部工具（只有全局 Multivac 有）。 */
  internalTools: CoordinatorInternalTools | undefined;
}

interface FakePromptCompletionControl {
  entered: Promise<void>;
  release: Promise<void>;
  markEntered: () => void;
  releaseNow: () => void;
}

export type FakeCoordinatorCall =
  | { method: 'turnExecution'; assistantSessionId: string; model: CoordinatorModelConfig; instructions: string }
  | { method: 'createSession'; input: CreateCoordinatorSessionInput }
  | { method: 'continueRecentSession'; input: CreateCoordinatorSessionInput }
  | { method: 'continueSession'; input: ContinueCoordinatorSessionInput }
  | { method: 'readActiveBranch'; assistantSessionId: string }
  | {
      method: 'prompt';
      assistantSessionId: string;
      text: string;
      quote?: CoordinatorQuote;
      context?: CoordinatorPromptContext;
      notice?: CoordinatorServerNotice;
    }
  | { method: 'steer' | 'followUp'; assistantSessionId: string; text: string; quote?: CoordinatorQuote; context?: CoordinatorSessionContext }
  | { method: 'abort' | 'disposeSession' | 'subscribe'; assistantSessionId: string }
  | { method: 'setModel'; assistantSessionId: string; model: CoordinatorModelConfig }
  | { method: 'setThinkingLevel'; assistantSessionId: string; level: CoordinatorThinkingLevel }
  | { method: 'dispose' };

export interface FakeCoordinatorAdapterOptions {
  protectedTranscripts?: ProtectedTranscriptStore;
  bashProcesses?: BashExecutionPort;
  promptScenario?: FakePromptScenario;
  now?: () => string;
  sourceInstanceIdFactory?: () => string;
  sessionPathRoot?: string;
  history?: readonly AssistantMessageView[];
  promptDelayMs?: number;
  promptBarrier?: Promise<void>;
  promptCompletionBarrier?: Promise<void>;
  promptReturnBarrier?: Promise<void>;
  abortBarrier?: Promise<void>;
  promptScenarioResolver?: (text: string) => FakePromptScenario;
  assistantResponseText?: string;
  continueRecentResumesExisting?: boolean;
  recentSessionModel?: CoordinatorModelConfig;
  /** 哪些会话以 fixture 历史开始；缺省全部会话都带 fixture 历史。 */
  seedsHistory?: (assistantSessionId: string) => boolean;
  /** 越界写入场景的授权决定；缺省时一律拒绝，与未接入授权的 Pi 适配器一致。 */
  authorizeToolCall?: CoordinatorToolAuthorizer;
  projectFileScope?: CoordinatorProjectFileScope;
  /**
   * 把会话的模型选择写到绑定的 runtimeSessionRef，模拟 Pi transcript 跨进程保留：
   * 服务重启后按绑定恢复时可以照常对账模型。只有 Fake 服务进程（E2E）开启。
   */
  persistSessionModels?: boolean;
}

function ok<T>(value: T): CoordinatorResult<T> {
  return { ok: true, value };
}

/**
 * Fake 仅模拟公共端口，既不读取模型密钥，也不访问网络。只有越界写入场景触及文件系统：
 * 按真实规则判定目录边界，经批准后把一个探针文件写到工作目录的上一级。
 */
/** 会话身份属于其他 harness：夹具不打开、不读取。 */
const FOREIGN_HARNESS = { ok: false, error: { code: 'SESSION_BINDING_MISMATCH', message: '会话属于其他执行器。' } } as const;

export class FakeCoordinatorAdapter implements CoordinatorAdapter {
  /** 夹具自己的 harness；它创建的绑定不能交给 Pi 续接，反之亦然。 */
  readonly harness = 'fake';
  readonly capabilities = { turnExecution: true, imageInput: true, steering: true, toolStopProof: true, skills: false } as const;
  /** 夹具不持有内部目录；装配方仍保护数据目录。 */
  readonly protectedPaths: readonly string[] = [];
  /** 独立过程持久化仅用于验证只读抽屉与重启读取。 */
  private readonly executionProcess = new Map<string, import('@multivac/contracts').SubagentProcessEntry[]>();
  private toolGuard: import('../../modules/sessions/coordinator-adapter.js').CoordinatorToolGuard | undefined;
  bindToolGuard(guard: import('../../modules/sessions/coordinator-adapter.js').CoordinatorToolGuard): void { this.toolGuard = guard; }
  bindTaskLease(): void {}
  /** 夹具不装载 Skill。 */
  bindSkills(): void {}
  readonly calls: FakeCoordinatorCall[] = [];

  private readonly bashProcesses: BashExecutionPort | undefined;
  private readonly sessions = new Map<string, FakeSessionState>();
  /** 已释放（如归档）会话的最后状态，充当 Pi transcript：按绑定恢复时沿用其历史与模型。 */
  private readonly releasedSessions = new Map<string, FakeSessionState>();
  private readonly promptScenario: FakePromptScenario;
  private readonly now: () => string;
  private readonly sourceInstanceIdFactory: () => string;
  private readonly sessionPathRoot: string;
  private readonly history: readonly AssistantMessageView[];
  private readonly promptDelayMs: number;
  private readonly promptBarrier: Promise<void> | undefined;
  private readonly promptCompletionBarrier: Promise<void> | undefined;
  private readonly promptReturnBarrier: Promise<void> | undefined;
  private readonly abortBarrier: Promise<void> | undefined;
  private readonly promptScenarioResolver: ((text: string) => FakePromptScenario) | undefined;
  private readonly assistantResponseText: string;
  private readonly continueRecentResumesExisting: boolean;
  private readonly recentSessionModel: CoordinatorModelConfig | undefined;
  private readonly seedsHistory: (assistantSessionId: string) => boolean;
  private readonly authorizeToolCall: CoordinatorToolAuthorizer | undefined;
  private readonly projectFileScope: CoordinatorProjectFileScope | undefined;
  private readonly protectedTranscripts: ProtectedTranscriptStore | undefined;
  private readonly persistSessionModels: boolean;
  private promptCompletionControl: FakePromptCompletionControl | null = null;
  private streamNextPrompt = false;
  private nextStreamingOptions: FakeStreamingTestOptions = {};
  private generation = 0;
  private activePromptCount = 0;
  private readonly promptIdleWaiters = new Set<() => void>();
  private modelFailureForTest: 'fail' | 'partial' | null = null;

  setModelFailureForTest(value: 'fail' | 'partial' | null): void { this.modelFailureForTest = value; }

  constructor(options: FakeCoordinatorAdapterOptions = {}) {
    this.protectedTranscripts = options.protectedTranscripts;
    this.bashProcesses = options.bashProcesses;
    this.promptScenario = options.promptScenario ?? 'success';
    this.now = options.now ?? (() => '2026-09-14T08:00:00.000Z');
    this.sourceInstanceIdFactory = options.sourceInstanceIdFactory ?? randomUUID;
    this.sessionPathRoot = options.sessionPathRoot ?? '/fake/pi-sessions';
    this.history = options.history ?? [];
    this.promptDelayMs = options.promptDelayMs ?? 0;
    this.promptBarrier = options.promptBarrier;
    this.promptCompletionBarrier = options.promptCompletionBarrier;
    this.promptReturnBarrier = options.promptReturnBarrier;
    this.abortBarrier = options.abortBarrier;
    this.promptScenarioResolver = options.promptScenarioResolver;
    this.assistantResponseText = options.assistantResponseText ?? 'Fake Multivac 已处理当前消息。';
    this.continueRecentResumesExisting = options.continueRecentResumesExisting ?? false;
    this.recentSessionModel = options.recentSessionModel;
    this.seedsHistory = options.seedsHistory ?? (() => true);
    this.authorizeToolCall = options.authorizeToolCall;
    this.projectFileScope = options.projectFileScope;
    this.persistSessionModels = options.persistSessionModels ?? false;
  }

  async createSession(
    input: CreateCoordinatorSessionInput,
  ): Promise<CoordinatorResult<CoordinatorSessionReady>> {
    this.calls.push({ method: 'createSession', input });
    const runtimeSessionId = `pi-fake-${input.assistantSessionId}`;
    const binding: CoordinatorSessionBinding = {
      assistantSessionId: input.assistantSessionId,
      harness: this.harness,
      runtimeSessionId,
      runtimeSessionRef: `${input.sessionDir ?? this.sessionPathRoot}/${encodeURIComponent(runtimeSessionId)}.jsonl`,
      updatedAt: this.now(),
    };

    return this.storeSession(
      binding, input.config, input.workingDirectory, input.initialEventSequence ?? 0, false, undefined, input.internalTools,
    );
  }

  async continueRecentSession(
    input: CreateCoordinatorSessionInput,
  ): Promise<CoordinatorResult<CoordinatorSessionReady>> {
    this.calls.push({ method: 'continueRecentSession', input });
    const runtimeSessionId = `pi-fake-${input.assistantSessionId}`;
    let config = this.continueRecentResumesExisting
      ? {
          ...input.config,
          model: this.recentSessionModel ?? input.config.model,
        }
      : input.resolveNewSessionConfig
        ? await input.resolveNewSessionConfig()
        : input.config;
    const binding = {
      assistantSessionId: input.assistantSessionId,
      harness: this.harness,
      runtimeSessionId,
      runtimeSessionRef: `${this.sessionPathRoot}/${encodeURIComponent(runtimeSessionId)}.jsonl`,
      updatedAt: this.now(),
    };
    if (this.continueRecentResumesExisting && input.resolveRecoveredSessionConfig) {
      const recovered = await input.resolveRecoveredSessionConfig({
        harness: this.harness,
        runtimeSessionId,
        runtimeSessionRef: binding.runtimeSessionRef,
      });
      if (!recovered) {
        return { ok: false, error: {
          code: 'MODEL_SELECTION_RECOVERY_REQUIRED',
          message: 'Pi session 缺少模型选择恢复记录。',
        } };
      }
      config = recovered;
    }
    if (input.persistModelSelectionRecovery) {
      const resolvedEndpoint = config.model.resolvedEndpoint ?? config.model.endpoint ??
        `https://${config.model.provider}.example/v1`;
      config = {
        ...config,
        model: {
          ...config.model,
          source: config.model.source ?? 'base',
          protocol: config.model.protocol ?? 'openai-responses',
          endpoint: config.model.endpointMode === 'pi-native-dynamic'
            ? config.model.endpoint ?? null : config.model.source === 'controlled' ? config.model.endpoint ?? null : resolvedEndpoint,
          resolvedEndpoint: config.model.endpointMode === 'pi-native-dynamic' ? null : resolvedEndpoint,
        },
      };
      try {
        await input.persistModelSelectionRecovery({
          harness: this.harness,
          runtimeSessionId,
          runtimeSessionRef: binding.runtimeSessionRef,
          model: config.model,
        });
      } catch {
        this.disposeSession(input.assistantSessionId);
        return { ok: false, error: {
          code: 'RUNTIME_OPERATION_FAILED',
          message: '模型选择恢复记录写入失败。',
        } };
      }
    }
    return this.storeSession(
      binding,
      config,
      input.workingDirectory,
      input.initialEventSequence ?? 0,
      this.continueRecentResumesExisting,
      undefined,
      input.internalTools,
    );
  }

  async continueSession(
    input: ContinueCoordinatorSessionInput,
  ): Promise<CoordinatorResult<CoordinatorSessionReady>> {
    this.calls.push({ method: 'continueSession', input });
    if (input.binding.harness !== this.harness) return FOREIGN_HARNESS;
    // Fake 历史只在内存中：不带 fixture 的会话恢复时沿用本进程内已有的历史（含已释放会话留下的历史）。
    const existing = this.sessions.get(input.binding.assistantSessionId)
      ?? this.releasedSessions.get(input.binding.assistantSessionId);
    const history = existing && !existing.seededHistory ? existing.history : undefined;
    this.releasedSessions.delete(input.binding.assistantSessionId);
    return this.storeSession(
      input.binding, input.config, input.workingDirectory, input.initialEventSequence ?? 0, true, history,
      input.internalTools,
    );
  }

  readActiveBranch(
    assistantSessionId: string,
  ): CoordinatorResult<CoordinatorHistorySnapshot> {
    this.calls.push({ method: 'readActiveBranch', assistantSessionId });
    const session = this.sessions.get(assistantSessionId);
    if (!session) {
      return this.sessionNotActive();
    }

    return ok({
      runtimeSessionId: session.binding.runtimeSessionId,
      leafEntryId: session.history.at(-1)?.runtimeEntryId ?? null,
      messages: session.history.map((message) => ({ ...message })),
    });
  }

  /** 子级过程按已有身份读取，跨重启只读私有记录。 */
  readExecutionProcess(sessionId: string, identity: CoordinatorSessionRecoveryIdentity) {
    if (identity.harness !== this.harness) return FOREIGN_HARNESS;
    const live = this.executionProcess.get(sessionId);
    if (live) return ok(structuredClone(live));
    try {
      const persisted = JSON.parse(readFileSync(identity.runtimeSessionRef, 'utf8'));
      if (persisted.runtimeSessionId !== identity.runtimeSessionId || !Array.isArray(persisted.executionProcess)) return this.sessionNotActive<import('@multivac/contracts').SubagentProcessEntry[]>();
      return ok(persisted.executionProcess as import('@multivac/contracts').SubagentProcessEntry[]);
    } catch { return this.sessionNotActive<import('@multivac/contracts').SubagentProcessEntry[]>(); }
  }

  private recordProcess(session: FakeSessionState, entry: Omit<import('@multivac/contracts').SubagentProcessEntry, 'id'>) {
    if (!session.config.subagent) return;
    const id = session.binding.assistantSessionId;
    const entries = this.executionProcess.get(id) ?? [];
    entries.push({ ...entry, id: String(entries.length) }); this.executionProcess.set(id, entries);
    this.persistSessionModel(session);
  }

  readPersistedHistory(identity: CoordinatorSessionRecoveryIdentity): CoordinatorResult<CoordinatorHistorySnapshot> {
    if (identity.harness !== this.harness) return FOREIGN_HARNESS;
    const session = [...this.sessions.values(), ...this.releasedSessions.values()]
      .find((item) => item.binding.runtimeSessionId === identity.runtimeSessionId);
    if (!session) return { ok: false, error: { code: 'SESSION_OPEN_FAILED', message: 'Fake 会话历史不可读取。' } };
    return ok({
      runtimeSessionId: session.binding.runtimeSessionId,
      leafEntryId: session.history.at(-1)?.runtimeEntryId ?? null,
      messages: session.history.map((message) => ({ ...message })),
    });
  }

  isStreaming(assistantSessionId: string): CoordinatorResult<boolean> {
    const session = this.sessions.get(assistantSessionId);
    return session ? ok(session.streaming) : this.sessionNotActive();
  }
  isBusy(assistantSessionId: string) { return this.isStreaming(assistantSessionId); }
  async validateModelSelection(assistantSessionId: string) {
    return this.sessions.has(assistantSessionId) ? ok(true) : this.sessionNotActive<boolean>();
  }

  readPersistedModelSelection(identity: CoordinatorSessionRecoveryIdentity) {
    if (identity.harness !== this.harness) return FOREIGN_HARNESS;
    const session = [...this.sessions.values(), ...this.releasedSessions.values()]
      .find((item) => item.binding.runtimeSessionId === identity.runtimeSessionId);
    if (session || !this.persistSessionModels) return ok(session ? this.modelState(session) : null);
    try {
      return ok(JSON.parse(this.protectedTranscripts?.has(identity.runtimeSessionRef) ? this.protectedTranscripts.read(identity.runtimeSessionRef) : readFileSync(identity.runtimeSessionRef, 'utf8')) as CoordinatorModelState);
    } catch {
      return ok(null);
    }
  }

  readModelSelection(assistantSessionId: string) {
    const session = this.sessions.get(assistantSessionId);
    if (!session) return this.sessionNotActive<import('../../modules/sessions/coordinator-adapter.js').CoordinatorSelectionSnapshot>();
    return ok({ runtimeSessionId: session.binding.runtimeSessionId, runtimeSessionRef: session.binding.runtimeSessionRef,
      model: { ...(session.turnBaseModel ?? session.model) }, durable: true,
      // 手动设置的推理能力优先；未设置时按夹具 provider 判断。
      availableThinkingLevels: (session.model.reasoning ?? session.model.provider === 'fixture-anthropic')
        ? [...FAKE_REASONING_LEVELS] : ['off'] as CoordinatorThinkingLevel[] });
  }

  async prepareTurnExecution(sessionId: string, model: CoordinatorModelConfig, instructions: string) {
    const session = this.sessions.get(sessionId);
    if (!session) return this.sessionNotActive<import('../../modules/sessions/coordinator-adapter.js').CoordinatorTurnPreparation>();
    const previous = session.model;
    const previousConfig = session.config;
    let activated = false;
    return ok({ model, supportsImageInput: model.imageInput !== false, activate: () => {
      if (session.streaming || session.turnBaseModel) throw new Error('会话仍在运行。');
      session.turnBaseModel = previous;
      session.model = { ...model };
      session.config = { ...session.config, model, systemPrompt: `${previousConfig.systemPrompt}\n\n${instructions}` };
      activated = true;
      this.calls.push({ method: 'turnExecution', assistantSessionId: sessionId, model: { ...model }, instructions });
    }, restore: () => {
      if (!activated) return;
      activated = false;
      session.model = previous;
      session.config = previousConfig;
      delete session.turnBaseModel;
    } });
  }

  /** E2E 只在显式武装后阻塞下一次 prompt 终态，避免依赖固定延迟观察 processing。 */
  armPromptCompletionBarrier(streaming = false, options: FakeStreamingTestOptions = {}): void {
    if (this.promptCompletionControl) {
      throw new Error('Fake prompt completion barrier 已经武装。');
    }
    let markEntered!: () => void;
    this.streamNextPrompt = streaming;
    this.nextStreamingOptions = { ...options };
    let releaseNow!: () => void;
    this.promptCompletionControl = {
      entered: new Promise<void>((resolve) => { markEntered = resolve; }),
      release: new Promise<void>((resolve) => { releaseNow = resolve; }),
      markEntered,
      releaseNow,
    };
  }

  taskToolsStopped(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.streaming === false;
  }

  private async waitForPromptCompletionControl(): Promise<void> {
    const promptCompletionControl = this.promptCompletionControl;
    if (promptCompletionControl) {
      promptCompletionControl.markEntered();
      await promptCompletionControl.release;
      if (this.promptCompletionControl === promptCompletionControl) {
        this.promptCompletionControl = null;
      }
    }
  }

  waitForPromptCompletionBarrierEntry(): Promise<void> {
    if (!this.promptCompletionControl) {
      return Promise.reject(new Error('Fake prompt completion barrier 尚未武装。'));
    }
    return this.promptCompletionControl.entered;
  }

  releasePromptCompletionBarrier(): void {
    this.promptCompletionControl?.releaseNow();
  }

  appendAssistantHistoryForTest(
    assistantSessionId: string,
    text: string,
    runtimeEntryId: string,
    runtimeMessageId?: string,
  ): void {
    const session = this.sessions.get(assistantSessionId);
    if (!session) throw new Error('Multivac 会话未激活。');
    session.history.push({
      id: `${session.binding.runtimeSessionId}:${runtimeEntryId}`,
      runtimeSessionId: session.binding.runtimeSessionId,
      runtimeEntryId,
      role: 'assistant',
      text,
      createdAt: this.now(),
      ...(runtimeMessageId ? { runtimeMessageId } : {}),
      ...(session.noteContext ? { noteContext: structuredClone(session.noteContext.snapshot) } : {}),
    });
  }

  /** 仅供 E2E 在用例之间恢复确定性会话现场。 */
  async resetForTest(): Promise<void> {
    this.modelFailureForTest = null;
    this.generation += 1;
    this.streamNextPrompt = false;
    this.nextStreamingOptions = {};
    for (const session of this.sessions.values()) {
      session.generation = this.generation;
      session.streaming = false;
      session.aborted = true;
      session.activeStreamingMessage = undefined;
      // 等待授权的调用随本轮一起结束，请求记为已取消。
      session.authorizationAbort?.abort();
    }
    this.promptCompletionControl?.releaseNow();
    this.promptCompletionControl = null;
    this.releasedSessions.clear();
    await this.waitForPromptIdle();
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (const session of this.sessions.values()) {
      session.history = session.seededHistory ? this.initialHistory(session.binding) : [];
      session.streaming = false;
      session.aborted = false;
      session.promptNumber = 0;
    }
  }

  async prompt(
    assistantSessionId: string,
    text: string,
    quote?: CoordinatorQuote,
    context?: CoordinatorPromptContext,
    notice?: CoordinatorServerNotice,
    images?: readonly CoordinatorImage[],
    skill?: CoordinatorSkill,
  ): Promise<CoordinatorResult<CoordinatorRunResult>> {
    this.activePromptCount += 1;
    try {
      return await this.runPrompt(assistantSessionId, text, quote, context, notice, images, skill);
    } finally {
      this.activePromptCount -= 1;
      if (this.activePromptCount === 0) {
        for (const resolve of this.promptIdleWaiters) resolve();
        this.promptIdleWaiters.clear();
      }
    }
  }

  private async runPrompt(
    assistantSessionId: string,
    text: string,
    quote?: CoordinatorQuote,
    promptContext?: CoordinatorPromptContext,
    notice?: CoordinatorServerNotice,
    images?: readonly CoordinatorImage[],
    skill?: CoordinatorSkill,
  ): Promise<CoordinatorResult<CoordinatorRunResult>> {
    this.calls.push({
      method: 'prompt', assistantSessionId, text, ...(quote ? { quote } : {}), ...(promptContext ? { context: promptContext } : {}),
      ...(notice ? { notice } : {}),
    });
    const session = this.sessions.get(assistantSessionId);
    if (!session) {
      return this.sessionNotActive();
    }
    const generation = session.generation;
    await this.promptBarrier;

    const scenario = this.promptScenarioResolver?.(text) ?? this.promptScenario;
    session.streaming = true;
    session.aborted = false;
    session.promptNumber += 1;
    const promptNumber = session.promptNumber;
    const streamResponse = this.streamNextPrompt;
    const streamingOptions = this.nextStreamingOptions;
    const responseText = streamingOptions.responseText ?? this.assistantResponseText;
    // 重置后 prompt 编号从头开始，自定义正文不能与其他用例复用流式消息身份。
    const runtimeMessageId = streamingOptions.responseText === undefined ? `assistant:prompt-${promptNumber}`
      : `assistant:prompt-${promptNumber}:fixture-${generation}`;
    this.streamNextPrompt = false;
    this.nextStreamingOptions = {};
    const failed = scenario === 'failure' || scenario === 'failureWithReason' || scenario === 'toolFailureThenFailure' ||
      scenario === 'compactionFailureThenFailure';
    const context = promptContext?.current;
    if (context?.kind === 'reading') session.readingContext = structuredClone(context);
    if (context?.kind === 'note') session.noteContext = structuredClone(context);
    else delete session.noteContext;
    this.appendHistory(session, 'user', text, `prompt-${promptNumber}-user`, quote, skill);
    if (context?.kind === 'daily-items') session.history.at(-1)!.dailyItems = context.items.map(({ id, title }) => ({ id, title }));
    if (context?.attachments) session.history[session.history.length - 1]!.attachments = structuredClone(context.attachments);
    if (images?.length) session.history[session.history.length - 1]!.imageIds = images.map(image => image.id);
    if (scenario === 'outsideWrite' || scenario === 'outsideRead') {
      return this.runOutsideAccess(session, promptNumber, generation, scenario === 'outsideRead' ? 'read' : 'write');
    }
    if (scenario === 'bash') return this.runBash(session, promptNumber, generation, text);
    if (scenario === 'steerTools') return this.runSteerTools(session, promptNumber, generation);
    if (scenario === 'internalTools') {
      return this.runInternalTools(session, promptNumber, generation, parseScriptedInternalToolCalls(text));
    }
    if (scenario === 'dailyContext') {
      this.emitUserMessage(session, promptNumber);
      const titles = context?.kind === 'daily-items' ? context.items.map(item => item.title).join('；') : '本轮没有收到日常事项。';
      return this.completeWithReply(session, promptNumber, images?.length ? `${titles}（收到 ${images.length} 张图片）` : titles);
    }
    if (scenario === 'serverNotice') {
      this.emitUserMessage(session, promptNumber);
      return this.completeWithReply(session, promptNumber, notice?.text ?? '本轮没有收到服务端通知。');
    }

    const intermediateFailureScenario =
      scenario === 'toolFailureThenSuccess' ||
      scenario === 'toolFailureThenFailure' ||
      scenario === 'compactionFailureThenSuccess' ||
      scenario === 'compactionFailureThenFailure';
    if (scenario === 'retryAndCompaction') {
      this.emitEvents(session, COORDINATOR_EVENT_FIXTURES.success.slice(0, 1));
      for (const event of COORDINATOR_EVENT_FIXTURES.retryAndCompaction) {
        this.emitEvents(session, [event]);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (streamResponse) this.emitEvents(session, COORDINATOR_EVENT_FIXTURES.success.slice(1, -1)
        .filter((event) => event.type !== 'coordinator.message.delta' || event.channel !== 'text'));
    } else if (scenario === 'multiStepTools') {
      // 与 Pi 一致：每轮生成的过程正文在调用工具前各自落入历史，最终回复最后落入。
      const fixtures = COORDINATOR_EVENT_FIXTURES.multiStepTools.map(event => {
        // 与 Pi 一致，不同执行的过程正文有独立身份，重复使用场景也不覆盖上一轮正文。
        return 'messageId' in event
          ? { ...event, messageId: `${event.messageId}:prompt-${promptNumber}:fixture-${this.generation}` }
          : event;
      });
      for (const event of fixtures.slice(0, -1)) {
        this.emitEvents(session, [event]);
        if (event.type !== 'coordinator.message.ended') continue;
        const text = fixtures.flatMap((candidate) => candidate.type === 'coordinator.message.delta' &&
          candidate.channel === 'text' && candidate.messageId === event.messageId ? [candidate.delta] : []).join('');
        this.appendHistory(session, 'assistant', text, `prompt-${promptNumber}-${event.messageId.replaceAll(':', '-')}`);
        session.history.at(-1)!.runtimeMessageId = event.messageId;
      }
    } else if (scenario === 'success' && streamingOptions.responseText !== undefined) {
      // 自定义纯正文不混入默认成功样例中的工具调用。
      this.emitEvents(session, COORDINATOR_EVENT_FIXTURES.success.slice(0, 1));
    } else if (intermediateFailureScenario) {
      // 流式最终回复在工具步骤结束后才开始，保持与 Pi 的事件顺序一致。
      const initialCount = streamResponse ? COORDINATOR_EVENT_FIXTURES[scenario].length - 1
        : scenario === 'toolFailureThenSuccess' || scenario === 'toolFailureThenFailure' ? 4 : 3;
      this.emitEvents(session, COORDINATOR_EVENT_FIXTURES[scenario].slice(0, initialCount));
    } else {
      const fixtures = COORDINATOR_EVENT_FIXTURES[scenario];
      const initialCount = streamResponse ? fixtures.length - 1
        : fixtures[0]?.type === 'coordinator.run.started' ? 1 : 0;
      this.emitEvents(session, fixtures.slice(0, initialCount).filter((event) =>
        !streamResponse || event.type !== 'coordinator.message.delta' || event.channel !== 'text'));
    }

    if (streamResponse) {
      const partialText = responseText.slice(0, Math.ceil(responseText.length / 2));
      session.activeStreamingMessage = {
        messageId: runtimeMessageId, partialText, promptNumber,
        terminalHistory: streamingOptions.terminalHistory ?? 'persist',
        followUps: streamingOptions.simulateFollowUps ? [] : null,
      };
      this.emitEvents(session, [{
        ...COORDINATOR_EVENT_FIXTURES.success[2]!,
        type: 'coordinator.message.delta', messageId: runtimeMessageId, channel: 'text',
        delta: partialText,
      }]);
    }

    const toolSteers: FakeSteer[] | undefined = scenario === 'toolFailureThenSuccess' || scenario === 'toolFailureThenFailure' ? [] : undefined;
    session.queuedSteers = toolSteers;
    await this.promptCompletionBarrier;
    await this.waitForPromptCompletionControl();
    if (session.generation !== generation || session.promptNumber !== promptNumber) return ok({ status: 'cancelled' });
    if (this.promptDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.promptDelayMs));
    }
    // 取消后可以开始新 Turn；旧延迟任务不得借用新 Turn 重置的 aborted 状态。
    if (session.generation !== generation || session.promptNumber !== promptNumber) return ok({ status: 'cancelled' });

    session.queuedSteers = undefined;
    if (session.aborted) {
      return ok({ status: 'cancelled' });
    }
    if (toolSteers) this.deliverSteers(session, promptNumber, toolSteers);

    if (streamResponse && !failed && scenario !== 'cancelled') {
      this.emitEvents(session, [{
        ...COORDINATOR_EVENT_FIXTURES.success[2]!,
        type: 'coordinator.message.delta', messageId: runtimeMessageId, channel: 'text',
        delta: responseText.slice(Math.ceil(responseText.length / 2)),
      }]);
    }

    const followUps = session.activeStreamingMessage?.followUps ?? [];
    if (streamResponse && (failed || scenario === 'cancelled')) {
      this.settleStreamingMessageForTest(session, failed ? 'failed' : 'cancelled');
    }

    if (!failed && scenario !== 'cancelled') {
      // Pi 在终态事件可见前已经更新 SessionManager；Fake 保持相同的快照顺序。
      this.appendHistory(
        session,
        'assistant',
        responseText,
        `prompt-${promptNumber}-assistant`,
      );
      session.history.at(-1)!.runtimeMessageId = runtimeMessageId;
      session.activeStreamingMessage = undefined;
      // 仅显式测试配置消费 followUp 队列；默认 Fake 仍只记录调用。
      for (const [index, followUp] of followUps.entries()) {
        const suffix = `prompt-${promptNumber}-follow-up-${index + 1}`;
        const messageId = `${runtimeMessageId}:followUp-${index + 1}`;
        const answer = `Fake followUp 已处理：${followUp}`;
        this.appendHistory(session, 'user', followUp, `${suffix}-user`);
        this.emitEvents(session, [
          { ...COORDINATOR_EVENT_FIXTURES.success[1]!, type: 'coordinator.message.started', role: 'assistant', messageId },
          { ...COORDINATOR_EVENT_FIXTURES.success[2]!, type: 'coordinator.message.delta', channel: 'text', messageId,
            delta: answer.slice(0, Math.ceil(answer.length / 2)) },
          { ...COORDINATOR_EVENT_FIXTURES.success[2]!, type: 'coordinator.message.delta', channel: 'text', messageId,
            delta: answer.slice(Math.ceil(answer.length / 2)) },
        ]);
        this.appendHistory(session, 'assistant', answer, `${suffix}-assistant`);
        session.history.at(-1)!.runtimeMessageId = messageId;
        this.emitEvents(session, [{ ...COORDINATOR_EVENT_FIXTURES.success[1]!,
          type: 'coordinator.message.ended', role: 'assistant', messageId, stopReason: 'stop' }]);
      }
    }

    if (scenario === 'retryAndCompaction') {
      this.emitEvents(session, COORDINATOR_EVENT_FIXTURES.success.slice(streamResponse ? -1 : 1));
    } else {
      const fixtures = COORDINATOR_EVENT_FIXTURES[scenario];
      const startOffset = streamResponse || scenario === 'multiStepTools' ? fixtures.length - 1
        : intermediateFailureScenario
          ? scenario === 'toolFailureThenSuccess' || scenario === 'toolFailureThenFailure' ? 4 : 3
          : fixtures[0]?.type === 'coordinator.run.started' ? 1 : 0;
      this.emitEvents(session, fixtures.slice(startOffset).filter((event) =>
        !streamResponse || event.type !== 'coordinator.message.delta'));
    }
    session.streaming = false;
    await this.promptReturnBarrier;

    const finalEvent: CoordinatorAdapterEvent | undefined =
      scenario === 'retryAndCompaction'
        ? COORDINATOR_EVENT_FIXTURES.success.at(-1)
        : COORDINATOR_EVENT_FIXTURES[scenario].at(-1);
    const usage = finalEvent && 'usage' in finalEvent ? finalEvent.usage : undefined;
    const status =
      failed
        ? 'failed'
        : scenario === 'cancelled'
          ? 'cancelled'
          : 'completed';

    const error = finalEvent?.type === 'coordinator.run.failed' ? finalEvent.error : undefined;
    return ok({ status, ...(error ? { error } : {}), ...(usage === undefined ? {} : { usage }) });
  }

  async steer(
    assistantSessionId: string,
    text: string,
    quote?: CoordinatorQuote,
    context?: CoordinatorSessionContext,
    images?: readonly CoordinatorImage[],
  ): Promise<CoordinatorResult<CoordinatorActionAccepted>> {
    this.calls.push({
      method: 'steer', assistantSessionId, text, ...(quote ? { quote } : {}), ...(context ? { context } : {}),
    });
    const session = this.sessions.get(assistantSessionId);
    if (session?.queuedSteers) {
      session.queuedSteers.push({ text, imageIds: images?.map(image => image.id) ?? [] });
    } else if (session && images?.length) {
      this.appendHistory(session, 'user', text, `steer-${session.history.length}`);
      session.history.at(-1)!.imageIds = images.map(image => image.id);
    }
    return this.acceptIfActive(assistantSessionId);
  }

  async followUp(
    assistantSessionId: string,
    text: string,
    quote?: CoordinatorQuote,
    context?: CoordinatorSessionContext,
    images?: readonly CoordinatorImage[],
  ): Promise<CoordinatorResult<CoordinatorActionAccepted>> {
    this.calls.push({
      method: 'followUp', assistantSessionId, text, ...(quote ? { quote } : {}), ...(context ? { context } : {}),
    });
    this.sessions.get(assistantSessionId)?.activeStreamingMessage?.followUps?.push(text);
    if (images?.length) {
      const session = this.sessions.get(assistantSessionId);
      if (session) { this.appendHistory(session, 'user', text, `followup-${session.history.length}`); session.history[session.history.length - 1]!.imageIds = images.map(image => image.id); }
    }
    return this.acceptIfActive(assistantSessionId);
  }

  async abort(assistantSessionId: string): Promise<CoordinatorResult<CoordinatorActionAccepted>> {
    this.calls.push({ method: 'abort', assistantSessionId });
    const session = this.sessions.get(assistantSessionId);
    if (!session) {
      return this.sessionNotActive();
    }

    await this.abortBarrier;
    if (session.streaming && !session.aborted) {
      // 与 Pi 一致：先中止本轮的 signal，等待授权的调用随之结束。
      session.authorizationAbort?.abort();
      session.aborted = true;
      session.streaming = false;
      this.settleStreamingMessageForTest(session, 'cancelled');
      this.emitFixture(session, 'cancelled');
    }
    return ok({ accepted: true });
  }

  async setModel(
    assistantSessionId: string,
    model: CoordinatorModelConfig,
    assertCurrent?: () => void,
  ): Promise<CoordinatorResult<CoordinatorModelUpdate>> {
    assertCurrent?.();
    this.calls.push({ method: 'setModel', assistantSessionId, model });
    const session = this.sessions.get(assistantSessionId);
    if (!session) {
      return this.sessionNotActive();
    }

    const failure = this.modelFailureForTest;
    this.modelFailureForTest = null;
    if (failure === 'fail') return { ok: false, error: { code: 'RUNTIME_OPERATION_FAILED', message: 'Fake Pi 切换失败。' } };
    // 与 Pi 一致：不支持推理的模型换用后推理等级归为 off。
    const reasoning = model.reasoning ?? model.provider !== 'fixture';
    session.model = { ...model, thinkingLevel: reasoning ? model.thinkingLevel : 'off' };
    this.persistSessionModel(session);
    if (failure === 'partial') return { ok: false, error: { code: 'RUNTIME_OPERATION_FAILED', message: 'Fake Pi 异步部分成功。' } };
    return ok({ model: this.modelState(session), diagnostics: [] });
  }

  async setThinkingLevel(
    assistantSessionId: string,
    level: CoordinatorThinkingLevel,
    assertCurrent?: () => void,
  ): Promise<CoordinatorResult<CoordinatorModelUpdate>> {
    assertCurrent?.();
    this.calls.push({ method: 'setThinkingLevel', assistantSessionId, level });
    const session = this.sessions.get(assistantSessionId);
    if (!session) {
      return this.sessionNotActive();
    }

    session.model = { ...session.model, thinkingLevel: level };
    this.persistSessionModel(session);
    return ok({ model: this.modelState(session), diagnostics: [] });
  }

  subscribe(
    assistantSessionId: string,
    listener: CoordinatorEventListener,
  ): CoordinatorResult<() => void> {
    this.calls.push({ method: 'subscribe', assistantSessionId });
    const session = this.sessions.get(assistantSessionId);
    if (!session) {
      return this.sessionNotActive();
    }

    session.listeners.add(listener);
    return ok(() => session.listeners.delete(listener));
  }

  disposeSession(assistantSessionId: string): void {
    this.calls.push({ method: 'disposeSession', assistantSessionId });
    const session = this.sessions.get(assistantSessionId);
    if (session) this.releasedSessions.set(assistantSessionId, session);
    this.sessions.delete(assistantSessionId);
  }

  dispose(): void {
    this.calls.push({ method: 'dispose' });
    this.sessions.clear();
    this.releasedSessions.clear();
  }

  /**
   * 越界访问：Agent 调用 write 写入工作目录上一级 `multivac-outside/` 中的探针文件（每次一个新文件），
   * 或调用 read 读取其中的 `read-probe.txt`。同一会话多次触发时目标都在同一个目录中，可以验证记住的授权。
   * 与 Pi 一致，工具开始事件早于授权，目录边界判定与授权决定都走真实实现，等待期间本轮保持运行：
   * - 批准（含按记住的授权放行）：写入或读取文件，本轮正常完成；
   * - 拒绝：不执行，Agent 带着拒绝原因回应，本轮正常完成；
   * - 超时（endTurn）：不执行，该调用以原因结束后本轮按取消结束；
   * - 停止本轮：abort 中止 signal，等待随之结束，本轮取消。
   */
  private async runOutsideAccess(
    session: FakeSessionState,
    promptNumber: number,
    generation: number,
    toolName: 'read' | 'write',
  ): Promise<CoordinatorResult<CoordinatorRunResult>> {
    const base = COORDINATOR_EVENT_FIXTURES.success;
    const toolCallId = `outside-${toolName}-${randomUUID()}`;
    const requestedPath = toolName === 'write'
      ? `../multivac-outside/${toolCallId}.txt`
      : '../multivac-outside/read-probe.txt';
    const content = 'Fake 越界写入';
    const input = toolName === 'write' ? { path: requestedPath, content } : { path: requestedPath };
    // 与 Pi 一致：用户消息先落入历史并发出消息事件，界面据此在等待授权前就回读到这条消息。
    const userMessageId = `user:prompt-${promptNumber}`;
    this.emitEvents(session, [base[0]!, {
      ...base[0]!, type: 'coordinator.message.started', role: 'user', messageId: userMessageId,
    }, {
      ...base[0]!, type: 'coordinator.message.ended', role: 'user', messageId: userMessageId,
    }, {
      ...base[0]!, type: 'coordinator.tool.started', toolCallId, toolName,
      argumentKeys: Object.keys(input),
      inputText: toolName === 'write' ? `path: ${requestedPath}\ncontent: ${content}` : `path: ${requestedPath}`,
      inputTruncated: false,
    }]);

    const controller = new AbortController();
    session.authorizationAbort = controller;
    let decision: CoordinatorToolAuthorizationDecision;
    let targetPath: string | undefined;
    try {
      const verdict = await judgeToolCall(toolName, input, session.workingDirectory.path, {},
        () => this.projectFileScope?.(session.binding.assistantSessionId, session.workingDirectory) ?? [], session.config.subagent);
      if (verdict.type === 'block') throw new Error(verdict.reason);
      if (!verdict.targetPath) throw new Error('无法确认文件目标。');
      targetPath = verdict.targetPath;
      decision = verdict.type === 'allow' ? { allowed: true } : this.authorizeToolCall
        ? await this.authorizeToolCall({
            assistantSessionId: session.binding.assistantSessionId, toolName, toolCallId,
            requestedPath, targetPath, reviewInput: structuredClone(input), workingDirectory: { ...session.workingDirectory },
          }, controller.signal)
        : { allowed: false, reason: `目标路径 ${targetPath} 位于会话工作目录之外，访问需要用户授权。` };
    } catch (error) {
      decision = { allowed: false, reason: error instanceof Error ? error.message : `授权请求没有完成，${toolName} 未执行。` };
    } finally {
      if (session.authorizationAbort === controller) session.authorizationAbort = undefined;
    }

    // 停止本轮或测试重置：abort 已发出取消终态。
    if (controller.signal.aborted || session.aborted || session.generation !== generation) {
      return ok({ status: 'cancelled' });
    }

    let executed = decision.allowed && targetPath !== undefined;
    let readText: string | null = null;
    if (executed && toolName === 'write') {
      const release = this.toolGuard?.acquire(session.binding.assistantSessionId, 'write', targetPath!);
      try { await mkdir(dirname(targetPath!), { recursive: true }); await writeFile(targetPath!, content); } finally { release?.(true); }
    } else if (executed) {
      readText = await readFile(targetPath!, 'utf8').catch(() => null);
      executed = readText !== null;
    }
    this.emitEvents(session, [{
      ...base[0]!, type: 'coordinator.tool.ended', toolCallId, toolName, isError: !executed,
    }]);
    if (!decision.allowed && decision.endTurn) {
      session.streaming = false;
      session.aborted = true;
      this.emitFixture(session, 'cancelled');
      return ok({ status: 'cancelled' });
    }

    const messageId = `assistant:prompt-${promptNumber}`;
    const answer = toolName === 'write'
      ? executed ? `已写入 ${targetPath}。` : `没有写入：${decision.allowed ? '' : decision.reason}`
      : executed ? `已读取 ${targetPath}：${readText}`
        : `没有读取：${decision.allowed ? `${targetPath} 不存在。` : decision.reason}`;
    this.emitEvents(session, [
      { ...base[0]!, type: 'coordinator.message.started', role: 'assistant', messageId },
      { ...base[0]!, type: 'coordinator.message.delta', channel: 'text', messageId, delta: answer },
      { ...base[0]!, type: 'coordinator.message.ended', role: 'assistant', messageId, stopReason: 'stop' },
    ]);
    this.appendHistory(session, 'assistant', answer, `prompt-${promptNumber}-assistant`);
    session.history.at(-1)!.runtimeMessageId = messageId;
    this.emitEvents(session, [base.at(-1)!]);
    session.streaming = false;
    return ok({ status: 'completed' });
  }

  /**
   * 按脚本依次调用内部工具，每次调用与 Pi 的顺序一致：工具开始事件 → 参数校验 → 目录边界判定（真实规则）→
   * 注册表执行（真实服务、幂等账本）→ 工具结束事件（成功时带公开的结果）。本会话没有注入的工具与 Pi 一样
   * 报告找不到，不会执行。最后以各次调用的结果作为回复，本轮正常完成；停止本轮时中止 signal，本轮取消。
   */
  private async runInternalTools(
    session: FakeSessionState,
    promptNumber: number,
    generation: number,
    calls: readonly ScriptedInternalToolCall[],
  ): Promise<CoordinatorResult<CoordinatorRunResult>> {
    const base = COORDINATOR_EVENT_FIXTURES.success;
    this.emitUserMessage(session, promptNumber);

    const controller = new AbortController();
    session.authorizationAbort = controller;
    const replies: string[] = [];
    const mcpCapabilities = new Map<string, string>();
    try {
      const execute = async (call: ScriptedInternalToolCall) => {
        const toolCallId = call.toolCallId ?? `internal-${randomUUID()}`;
        // Fake 可用 "$mcp:工具名" 引用本轮目录中的真实能力 ID。
        const args = call.toolName === 'call_mcp_tool' && isPlainRecord(call.args)
          && typeof call.args.capabilityId === 'string' && call.args.capabilityId.startsWith('$mcp:')
          ? { ...call.args, capabilityId: mcpCapabilities.get(call.args.capabilityId.slice(5)) ?? '' } : call.args;
        this.emitEvents(session, [{
          ...base[0]!, type: 'coordinator.tool.started', toolCallId, toolName: call.toolName,
          argumentKeys: isPlainRecord(args) ? Object.keys(args) : [],
          inputText: toolInputText(call.toolName, args),
          inputTruncated: false,
        }]);
        this.recordProcess(session, { role: 'tool', toolName: call.toolName, toolCallId, phase: 'input', text: call.toolName === 'propose_install_skill' ? toolInputText(call.toolName, args) : JSON.stringify(args) });
        const outcome = await this.callInternalTool(session, call.toolName, toolCallId, args, controller.signal);
        if (controller.signal.aborted || session.aborted || session.generation !== generation) {
          return ok({ status: 'cancelled' });
        }
        this.emitEvents(session, [{
          ...base[0]!, type: 'coordinator.tool.ended', toolCallId, toolName: call.toolName, isError: !outcome.ok,
          ...(outcome.ok ? { result: outcome.result } : {}),
        }]);
        this.recordProcess(session, { role: 'tool', toolName: call.toolName, toolCallId, phase: 'output', text: outcome.ok ? outcome.content : outcome.reason });
        if (outcome.ok && call.toolName === 'list_mcp_tools') {
          const { items } = JSON.parse(outcome.content) as { items: { name: string; capabilityId: string }[] };
          for (const item of items) mcpCapabilities.set(item.name, item.capabilityId);
        }
        replies.push(outcome.ok ? outcome.content : `${call.toolName} 没有完成：${outcome.reason}`);
      };
      if (calls.every(call => call.toolName === 'delegate_to_subagent')) await Promise.all(calls.map(execute));
      else for (const call of calls) await execute(call);
    } finally {
      if (session.authorizationAbort === controller) session.authorizationAbort = undefined;
    }

    return this.completeWithReply(session, promptNumber, replies.join('\n\n') || '消息中没有可以调用的内部工具。');
  }

  /** Fake 只替代模型选择；bash 工具定义、登记、进程与取消均走真实执行链。 */
  private async runBash(session: FakeSessionState, promptNumber: number, generation: number, text: string): Promise<CoordinatorResult<CoordinatorRunResult>> {
    this.emitUserMessage(session, promptNumber);
    const controller = new AbortController(); session.authorizationAbort = controller;
    const toolCallId = `bash-${randomUUID()}`;
    let answer = '';
    try {
      if (!this.bashProcesses || session.config.readingOnly || session.config.subagent && session.config.subagent.mode !== 'execute') throw new Error('当前测试宿主没有 bash 执行能力。');
      const tool = managedBashTool(session.binding.assistantSessionId, session.workingDirectory.path, this.bashProcesses);
      const args = JSON.parse(text.split('bash执行：')[1]!.split('\n')[0]!);
      if (!Check(tool.parameters, args)) throw new Error('bash 参数无效。');
      this.emitEvents(session, [{ ...COORDINATOR_EVENT_FIXTURES.success[0]!, type: 'coordinator.tool.started', toolCallId, toolName: 'bash', argumentKeys: Object.keys(args), inputText: args.command, inputTruncated: false }]);
      this.recordProcess(session, { role: 'tool', toolName: 'bash', toolCallId, phase: 'input', text: JSON.stringify(args) });
      const result = await tool.execute(toolCallId, args, controller.signal, undefined, undefined as never);
      answer = result.content.flatMap(item => item.type === 'text' ? [item.text] : []).join('\n');
      this.recordProcess(session, { role: 'tool', toolName: 'bash', toolCallId, phase: 'output', text: answer });
      this.emitEvents(session, [{ ...COORDINATOR_EVENT_FIXTURES.success[0]!, type: 'coordinator.tool.ended', toolCallId, toolName: 'bash', isError: false }]);
    } catch (error) { answer = error instanceof Error ? error.message : 'bash 执行失败。'; }
    finally { if (session.authorizationAbort === controller) session.authorizationAbort = undefined; }
    if (controller.signal.aborted || session.aborted || session.generation !== generation) { session.streaming = false; return ok({ status: 'cancelled' }); }
    return this.completeWithReply(session, promptNumber, answer);
  }

  /** 工具结束后交付已接收的插入消息，历史与实时消息共用同一身份。 */
  private deliverSteers(session: FakeSessionState, promptNumber: number, delivered: FakeSteer[]): void {
    const base = COORDINATOR_EVENT_FIXTURES.success;
    for (const [index, { text, imageIds }] of delivered.entries()) {
      const messageId = `user:steer-${promptNumber}-${index + 1}:fixture-${this.generation}`;
      this.appendHistory(session, 'user', text, `prompt-${promptNumber}-steer-${index + 1}`);
      if (imageIds.length) session.history.at(-1)!.imageIds = imageIds;
      session.history.at(-1)!.runtimeMessageId = messageId;
      this.emitEvents(session, [
        { ...base[0]!, type: 'coordinator.message.started', role: 'user', messageId },
        { ...base[0]!, type: 'coordinator.message.ended', role: 'user', messageId },
      ]);
    }
  }

  /**
   * 运行中调整：第一个工具一直执行到收到 steer 为止；与 Pi 一致，调整消息在当前工具结束后才交付，
   * 交付时落入历史并发出用户消息事件，之后的工具属于调整后的这一段。停止本轮或测试重置时结束等待。
   */
  private async runSteerTools(
    session: FakeSessionState,
    promptNumber: number,
    generation: number,
  ): Promise<CoordinatorResult<CoordinatorRunResult>> {
    const base = COORDINATOR_EVENT_FIXTURES.success;
    const interrupted = () => session.aborted || session.generation !== generation;
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    // 与 Pi 一致，用户消息的运行身份与历史中的身份相同；测试重置后不复用旧身份。
    const userMessageId = (suffix: string) => `user:${suffix}:fixture-${this.generation}`;
    const promptMessageId = userMessageId(`prompt-${promptNumber}`);
    session.history.at(-1)!.runtimeMessageId = promptMessageId;
    this.emitEvents(session, [base[0]!,
      { ...base[0]!, type: 'coordinator.message.started', role: 'user', messageId: promptMessageId },
      { ...base[0]!, type: 'coordinator.message.ended', role: 'user', messageId: promptMessageId },
    ]);
    const queued: FakeSteer[] = [];
    session.queuedSteers = queued;
    try {
      const firstToolCallId = `steer-first-${randomUUID()}`;
      this.emitEvents(session, [{
        ...base[0]!, type: 'coordinator.tool.started', toolCallId: firstToolCallId, toolName: 'read',
        argumentKeys: ['path'], inputText: 'path: 调整前的第一步', inputTruncated: false,
      }]);
      while (queued.length === 0 && !interrupted()) await pause(20);
      if (interrupted()) return ok({ status: 'cancelled' });
      this.emitEvents(session, [{
        ...base[0]!, type: 'coordinator.tool.ended', toolCallId: firstToolCallId, toolName: 'read', isError: false,
      }]);

      const delivered = queued.splice(0);
      this.deliverSteers(session, promptNumber, delivered);

      const secondToolCallId = `steer-second-${randomUUID()}`;
      this.emitEvents(session, [{
        ...base[0]!, type: 'coordinator.tool.started', toolCallId: secondToolCallId, toolName: 'read',
        argumentKeys: ['path'], inputText: 'path: 按调整继续的第二步', inputTruncated: false,
      }]);
      // 自动化场景在第二个工具可见时核对消息归属，手动体验沿用短暂停顿。
      if (this.promptCompletionControl) await this.waitForPromptCompletionControl();
      else await pause(1200);
      if (interrupted()) return ok({ status: 'cancelled' });
      this.emitEvents(session, [{
        ...base[0]!, type: 'coordinator.tool.ended', toolCallId: secondToolCallId, toolName: 'read', isError: false,
      }]);
      return this.completeWithReply(session, promptNumber, `已按调整处理：${delivered.map(item => item.text).join('；')}`);
    } finally {
      session.queuedSteers = undefined;
    }
  }

  /** 与 Pi 一致：本轮开始，先发出用户消息的开始与结束。 */
  private emitUserMessage(session: FakeSessionState, promptNumber: number): void {
    const base = COORDINATOR_EVENT_FIXTURES.success;
    const userMessageId = `user:prompt-${promptNumber}`;
    this.emitEvents(session, [base[0]!, {
      ...base[0]!, type: 'coordinator.message.started', role: 'user', messageId: userMessageId,
    }, {
      ...base[0]!, type: 'coordinator.message.ended', role: 'user', messageId: userMessageId,
    }]);
  }

  /** 以一条完整的助手回复结束本轮：回复落入历史后发出终态事件。 */
  private completeWithReply(
    session: FakeSessionState,
    promptNumber: number,
    answer: string,
  ): CoordinatorResult<CoordinatorRunResult> {
    const base = COORDINATOR_EVENT_FIXTURES.success;
    const messageId = `assistant:prompt-${promptNumber}`;
    this.emitEvents(session, [
      { ...base[0]!, type: 'coordinator.message.started', role: 'assistant', messageId },
      { ...base[0]!, type: 'coordinator.message.delta', channel: 'text', messageId, delta: answer },
      { ...base[0]!, type: 'coordinator.message.ended', role: 'assistant', messageId, stopReason: 'stop' },
    ]);
    this.appendHistory(session, 'assistant', answer, `prompt-${promptNumber}-assistant`);
    session.history.at(-1)!.runtimeMessageId = messageId;
    this.emitEvents(session, [base.at(-1)!]);
    session.streaming = false;
    return ok({ status: 'completed' });
  }

  private async callInternalTool(
    session: FakeSessionState,
    toolName: string,
    toolCallId: string,
    args: unknown,
    signal: AbortSignal,
  ): Promise<InternalToolOutcome> {
    const tools = session.internalTools;
    // 与 Pi 一致：会话中没有这个工具（工作会话没有任何内部工具）时直接报告找不到。
    if (!tools?.specs.some((spec) => spec.name === toolName)) {
      return { ok: false, reason: `Tool ${toolName} not found` };
    }
    const checked = tools.validate(toolName, args);
    if (!checked.ok) return checked;
    const verdict = await judgeToolCall(
      toolName, isPlainRecord(checked.value) ? checked.value : {}, session.workingDirectory.path,
      internalToolBoundary(tools.specs), () => [], session.config.subagent,
    );
    if (verdict.type !== 'allow') {
      return { ok: false, reason: verdict.type === 'block' ? verdict.reason : `${toolName} 没有目录边界规则，调用未执行。` };
    }
    return tools.invoke(
      { assistantSessionId: session.binding.assistantSessionId, toolName, toolCallId, args: checked.value },
      signal,
    );
  }

  /** 终态前先保存可校准正文；omit 专门覆盖 Pi 历史没有该消息的情况。 */
  private settleStreamingMessageForTest(session: FakeSessionState, outcome: 'failed' | 'cancelled'): void {
    const message = session.activeStreamingMessage;
    if (!message || message.promptNumber !== session.promptNumber) return;
    session.activeStreamingMessage = undefined;
    if (message.terminalHistory === 'persist') {
      const text = `${message.partialText}（${outcome === 'failed' ? '失败' : '取消'}已校准）`;
      this.appendHistory(session, 'assistant', text, `prompt-${message.promptNumber}-assistant`);
      session.history.at(-1)!.runtimeMessageId = message.messageId;
    }
    this.emitEvents(session, [{ ...COORDINATOR_EVENT_FIXTURES.success[1]!,
      type: 'coordinator.message.ended', role: 'assistant', messageId: message.messageId,
      stopReason: outcome === 'failed' ? 'error' : 'aborted' }]);
  }

  private storeSession(
    binding: CoordinatorSessionBinding,
    config: CoordinatorRuntimeConfig,
    workingDirectory: WorkingDirectory,
    sequence: number,
    resumedExistingSession: boolean,
    history?: AssistantMessageView[],
    internalTools?: CoordinatorInternalTools,
  ): CoordinatorResult<CoordinatorSessionReady> {
    const seededHistory = this.seedsHistory(binding.assistantSessionId);
    const session: FakeSessionState = {
      binding,
      config,
      model: { ...config.model },
      sequence,
      sourceInstanceId: this.sourceInstanceIdFactory(),
      listeners: new Set(),
      history: history ?? (seededHistory ? this.initialHistory(binding) : []),
      seededHistory,
      streaming: false,
      aborted: false,
      promptNumber: 0,
      generation: this.generation,
      activeStreamingMessage: undefined,
      workingDirectory: { ...workingDirectory },
      authorizationAbort: undefined,
      internalTools,
    };
    this.sessions.set(binding.assistantSessionId, session);
    this.persistSessionModel(session);

    return ok({
      binding,
      activeToolNames: [...(config.subagent ? ['read', 'grep', 'find', 'ls', ...(config.subagent.mode !== 'read' ? ['write', 'edit'] : []), ...(config.subagent.mode === 'execute' ? ['bash'] : [])] : COORDINATOR_TOOL_ALLOWLIST), ...(internalTools?.specs.map((spec) => spec.name) ?? [])],
      model: this.modelState(session),
      modelConfig: { ...session.config.model },
      diagnostics: [],
      resumedExistingSession,
    });
  }

  /** 模型选择随会话写入 runtimeSessionRef（Fake 的 transcript 替身），供重启后对账。 */
  private persistSessionModel(session: FakeSessionState): void {
    if (!this.persistSessionModels) return;
    const path = session.binding.runtimeSessionRef, content = JSON.stringify({ ...this.modelState(session), ...(session.config.subagent ? { runtimeSessionId: session.binding.runtimeSessionId, executionProcess: this.executionProcess.get(session.binding.assistantSessionId) ?? [] } : {}) });
    if (this.protectedTranscripts?.has(path)) this.protectedTranscripts.write(path, content);
    else if (this.protectedTranscripts?.forSession(session.binding.assistantSessionId)) this.protectedTranscripts.create(session.binding.assistantSessionId, path, content);
    else writeFileSync(path, content);
  }

  private initialHistory(binding: CoordinatorSessionBinding): AssistantMessageView[] {
    const seen = new Set<string>();
    return this.history.flatMap((message) => {
      if (seen.has(message.runtimeEntryId)) return [];
      seen.add(message.runtimeEntryId);
      return [{
        ...message,
        id: `${binding.runtimeSessionId}:${message.runtimeEntryId}`,
        runtimeSessionId: binding.runtimeSessionId,
      }];
    });
  }

  private waitForPromptIdle(): Promise<void> {
    if (this.activePromptCount === 0) return Promise.resolve();
    return new Promise((resolve) => this.promptIdleWaiters.add(resolve));
  }

  private emitFixture(session: FakeSessionState, scenario: keyof typeof COORDINATOR_EVENT_FIXTURES): void {
    this.emitEvents(session, COORDINATOR_EVENT_FIXTURES[scenario]);
  }

  private emitEvents(
    session: FakeSessionState,
    fixtures: readonly CoordinatorAdapterEvent[],
  ): void {
    for (const fixture of fixtures) {
      session.sequence += 1;
      const cursor = `${session.binding.runtimeSessionId}:${session.sourceInstanceId}:${session.sequence}`;
      const event = {
        ...fixture,
        eventId: cursor,
        cursor,
        sequence: session.sequence,
        sourceInstanceId: session.sourceInstanceId,
        assistantSessionId: session.binding.assistantSessionId,
        runtimeSessionId: session.binding.runtimeSessionId,
        // 夹具只提供事件结构；时间戳使用当前时钟，前端时间线才能把工具记录放回所属 Turn。
        occurredAt: this.now(),
      } as CoordinatorAdapterEvent;

      for (const listener of [...session.listeners]) {
        listener(event);
      }
    }
  }

  private acceptIfActive(
    assistantSessionId: string,
  ): CoordinatorResult<CoordinatorActionAccepted> {
    return this.sessions.has(assistantSessionId)
      ? ok({ accepted: true })
      : this.sessionNotActive();
  }

  private appendHistory(
    session: FakeSessionState,
    role: 'user' | 'assistant',
    text: string,
    suffix: string,
    quote?: CoordinatorQuote,
    skill?: CoordinatorSkill,
  ): void {
    // 测试重置保留旧命令事件；新历史不能复用旧 entry，否则旧锚点会误认成当前回复。
    this.recordProcess(session, { role, text });
    const runtimeEntryId = `entry-${suffix}${this.generation ? `:fixture-${this.generation}` : ''}`;
    session.history.push({
      id: `${session.binding.runtimeSessionId}:${runtimeEntryId}`,
      runtimeSessionId: session.binding.runtimeSessionId,
      runtimeEntryId,
      role,
      text,
      createdAt: this.now(),
      // 与 Pi 投影一致：引用随所属用户消息一起回到历史，而不是独立条目。
      ...(session.noteContext ? { noteContext: structuredClone(session.noteContext.snapshot) } : {}),
      ...(session.readingContext ? { readingReference: session.readingContext.reference,
        ...(session.readingContext.currentPage ? { readingPageReference: session.readingContext.currentPage } : {}),
        ...(session.readingContext.referenceKind ? { readingReferenceKind: session.readingContext.referenceKind } : {}),
      } : {}),
      // 与 Pi 投影一致：Skill 只以身份与名称回到所属用户消息，正文不进入历史。
      ...(skill && role === 'user' ? { skill: { skillId: skill.skillId, version: skill.version, label: skill.label } } : {}),
      ...(quote && role === 'user'
        ? {
            quote: quote.sourceKind === 'mcp' ? quote : quote.sourceKind === 'book' ? { sourceKind: 'book', sourceBook: quote.sourceBook, text: quote.text, sourceTitle: quote.sourceTitle, ...(quote.sourceMessage ? { sourceMessage: quote.sourceMessage } : {}), ...(quote.sourceNote ? { sourceNote: quote.sourceNote } : {}) } : quote.sourceKind === 'file' ? (quote.quoteKind === 'source' ? { sourceKind: 'file', quoteKind: 'source', sourceFile: { root: quote.sourceFile.root, path: quote.sourceFile.path }, text: '', sourceSessionId: quote.source.sessionId, sourceTitle: quote.source.title } : { sourceKind: 'file', sourceFile: quote.sourceFile, text: quote.text, sourceSessionId: quote.source.sessionId, sourceTitle: quote.source.title }) : {
              sourceRuntimeSessionId: quote.source?.runtimeSessionId ?? session.binding.runtimeSessionId,
              sourceRuntimeEntryId: quote.sourceRuntimeEntryId,
              sourceRole: quote.sourceRole,
              text: quote.text,
              ...(quote.source ? { sourceSessionId: quote.source.sessionId, sourceTitle: quote.source.title } : {}),
            },
          }
        : {}),
    });
  }

  private modelState(session: FakeSessionState): CoordinatorModelState {
    return {
      provider: session.model.provider,
      modelId: session.model.modelId,
      thinkingLevel: session.model.thinkingLevel,
    };
  }

  supportsImageInput(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    return !!session && session.model.imageInput !== false;
  }
  /** 夹具不保存图片内容；历史图片以附件身份呈现。 */
  readImageContents(): readonly CoordinatorImage[] { return []; }

  private sessionNotActive<T>(): CoordinatorResult<T> {
    return {
      ok: false,
      error: { code: 'SESSION_NOT_ACTIVE', message: 'Multivac 会话未激活。' },
    };
  }
}
