import { createPiModelRuntime } from './pi-model-runtime.js';
import { protectedPiSession } from './pi-protected-session.js';
import type { ProtectedTranscriptStore } from '../../modules/notes/protected-transcript.js';
import { claudeCompactionPrefix } from './claude-compaction-prefix.js';
import { compactPiContext } from './pi-context-compaction.js';
import type { ContextCompactionOperation } from '@multivac/contracts';
import { ANALYSIS_TOOL_NAMES, READING_PAGE_TOOL_NAMES } from '@multivac/contracts';
import type { PiSkills } from './pi-skills.js';
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from 'node:fs';
import { join, resolve } from 'node:path';
import type {
  CoordinatorDiagnostic,
  CoordinatorErrorCode,
  CoordinatorRuntimeConfig,
  CoordinatorThinkingLevel,
} from '@multivac/contracts';
import {
  buildSessionContext,
  createAgentSession,
  estimateTokens,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSessionEventListener,
  type CreateAgentSessionOptions,
  type CreateAgentSessionResult,
  type CreateModelRuntimeOptions,
  type SessionEntry,
} from '@earendil-works/pi-coding-agent';
import { createControlledResourceLoader } from './controlled-resource-loader.js';
import { createBoundaryFileTools, createBoundarySearchTools, type OutsideWorkingDirectoryAuthorizer, type ToolBoundaryExtensionOptions } from './pi-tool-boundary.js';
import { internalToolBoundary, type PiInternalToolSet } from './pi-internal-tools.js';
import { createPiRequestRuntime } from './pi-request-runtime.js';
import { resolvePiRequestEndpoint, type PiResolvedRequestEndpoint } from './pi-model-auth.js';
import { securePiAuthFile } from './pi-credential-security.js';
import { managedBashTool, type BashExecutionPort } from './managed-bash-tool.js';
import { NativeTaskTools, type NativeTaskLease } from './native-task-tools.js';
import { TaskToolLifecycle } from './task-tool-lifecycle.js';
import type { ExecutionDiagnostics } from '../../application/execution-diagnostics.js';
import type { SearchActivity } from '../../modules/web/native-search.js';
import { nativeCandidate } from './pi-web-request.js';
import { observedModelRuntime } from './observed-model-runtime.js';
import { usageModelRuntime } from './usage-model-runtime.js';
import { retryGatewayTransientErrors } from './gateway-retryable-errors.js';
import type { ModelUsageRecorder } from '../../modules/usage/model-usage.js';
import {
  equalModelEndpoints,
  safeModelEndpoint,
  safeModelProtocol,
  isPiNativeDynamicEndpoint,
} from '../../modules/sessions/model-selection-recovery.js';
import type {
  CoordinatorModelSelectionRecoveryInput,
  CoordinatorSessionRecoveryIdentity,
} from '../../modules/sessions/coordinator-adapter.js';

/** Pi 执行器的 harness 标识；存量会话（迁移前创建）都属于它。 */
export const PI_HARNESS = 'pi';

export type PiCoordinatorModel = NonNullable<ReturnType<ModelRuntime['getModel']>>;

/**
 * 所有会话都启用的 Pi 内置工具。新开放的工具还要在目录边界扩展（pi-tool-boundary.ts）中声明规则。
 * 各类会话按服务端配置携带内部工具（见 PiCoordinatorSessionFactoryInput.internalTools）。
 * 工具集中没有任何直接扩大权限的能力（挂载目录、新建项目、归入项目、放宽规则），这些只能由用户在界面中确认。
 */
export const COORDINATOR_TOOL_ALLOWLIST = ['read', 'bash', 'edit', 'write'] as const;
export type CoordinatorToolName = (typeof COORDINATOR_TOOL_ALLOWLIST)[number];

const sessionOperationTails = new Map<string, Promise<void>>();

function serializeSessionOperation<T>(
  input: Pick<PiCoordinatorSessionFactoryInput, 'cwd' | 'agentDir' | 'sessionDir'>,
  operation: () => Promise<T>,
): Promise<T> {
  const key = resolve(SessionManager.create(input.cwd, input.sessionDir).getSessionDir());
  const previous = sessionOperationTails.get(key) ?? Promise.resolve();
  const result = previous.catch(() => {}).then(operation);
  const tail = result.then(() => undefined, () => undefined);
  sessionOperationTails.set(key, tail);
  void tail.then(() => {
    if (sessionOperationTails.get(key) === tail) sessionOperationTails.delete(key);
  });
  return result;
}

export interface PiCoordinatorAgentSession {
  taskToolsStopped?(): boolean;
  readonly sessionId: string;
  readonly sessionFile: string | undefined;
  readonly model: PiCoordinatorModel | undefined;
  readonly thinkingLevel: CoordinatorThinkingLevel;
  readonly isStreaming: boolean;
  readonly isIdle?: boolean;
  compactContext?(operation: ContextCompactionOperation): Promise<ContextCompactionOperation>;
  getActiveBranch(): SessionEntry[];
  getContextUsage?(): { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
  /** 按 Pi 字符启发式估算完整上下文（系统提示、启用工具定义与 Agent 消息）；仅在缺少可信用量时使用。 */
  estimateContextTokens?(): number;
  prompt(text: string, options?: { images?: { type: 'image'; mimeType: string; data: string }[] }): Promise<void>;
  steer(text: string, images?: { type: 'image'; mimeType: string; data: string }[]): Promise<void>;
  followUp(text: string, images?: { type: 'image'; mimeType: string; data: string }[]): Promise<void>;
  /** 向会话追加一条参与 LLM 上下文的 custom message；Pi 的消息类型不越过该端口。 */
  sendCustomMessage(
    message: { customType: string; content: string; display: boolean; details?: unknown },
    options?: { deliverAs?: 'steer' | 'followUp' | 'nextTurn' },
  ): Promise<void>;
  abort(): Promise<void>;
  subscribe(listener: AgentSessionEventListener): () => void;
  getActiveToolNames(): string[];
  /** 临时改 Agent 内存；收尾必要时追加原模型恢复记录，不经永久选模 setter 或修改 settings。 */
  applyTurnConfig?(model: PiCoordinatorModel, level: CoordinatorThinkingLevel, instructions: string): () => void;
  setModel(model: PiCoordinatorModel): Promise<void>;
  setThinkingLevel(level: CoordinatorThinkingLevel): void;
  getAvailableThinkingLevels?(): CoordinatorThinkingLevel[];
  dispose(): void;
}

export interface PiCoordinatorModelRuntime {
  getModel(providerId: string, modelId: string): PiCoordinatorModel | undefined;
  hasConfiguredAuth(providerId: string): boolean;
}

export interface PiCoordinatorSessionResources {
  session: PiCoordinatorAgentSession;
  modelRuntime: PiCoordinatorModelRuntime;
  diagnostics: CoordinatorDiagnostic[];
  resumedExistingSession: boolean;
  appliedModelConfig: CoordinatorRuntimeConfig['model'];
  subscribeSearch?: (active: () => boolean, publish: (event: SearchActivity) => void) => () => void;
  prepareModel?: (config: CoordinatorRuntimeConfig['model']) => Promise<{
    model: PiCoordinatorModel;
    config: CoordinatorRuntimeConfig['model'];
    activate: () => void;
    rollback: () => void;
  }>;
}

export interface PiCoordinatorSessionFactoryInput {
  toolGuard?: { sessionId: string; tools: import('../../modules/sessions/coordinator-adapter.js').CoordinatorToolGuard };
  protectedTranscripts?: ProtectedTranscriptStore;
  assistantSessionId?: string;
  bashProcesses?: BashExecutionPort;
  skills?: PiSkills;
  /** 仅用于显式恢复旧隔离执行；新任务只添加运行管理。 */
  taskIsolation?: boolean;
  taskExecution?: boolean;
  taskProtectedPaths?: readonly string[];
  taskLease?: NativeTaskLease;
  executionDiagnostics?: ExecutionDiagnostics;
  usageRecorder?: ModelUsageRecorder;
  /**
   * 会话工作目录，取自 Multivac 会话记录。SettingsManager、工具与 Pi 会话运行时都按它构建，
   * 新建时写入 Pi 会话头；恢复时显式覆盖会话头中的 cwd。
   */
  cwd: string;
  agentDir: string;
  /** Pi session 文件目录，位于内部数据目录，与工作目录无关。 */
  sessionDir?: string;
  config: CoordinatorRuntimeConfig;
  resolveNewSessionConfig?: () => Promise<CoordinatorRuntimeConfig>;
  resolveRecoveredSessionConfig?: (
    identity: CoordinatorSessionRecoveryIdentity,
  ) => Promise<CoordinatorRuntimeConfig | null>;
  persistModelSelectionRecovery?: (
    input: CoordinatorModelSelectionRecoveryInput,
  ) => Promise<void>;
  /** 文件工具访问工作目录之外的路径时的授权决定；缺省时一律拒绝。 */
  authorizeOutsideAccess?: OutsideWorkingDirectoryAuthorizer;
  projectDirectories?: () => readonly string[];
  /** 可选择 bash 启动目录的工作会话：范围外的 cwd 或声明路径经授权卡单次批准。 */
  bashAuthorization?: boolean;
  /**
   * 本会话的内部工具：以 customTools 注入，在目录边界中按效果类别声明规则，并在提示词中生成说明。
   * 未传入的工具不会出现在 Pi 中。
   */
  internalTools?: PiInternalToolSet;
}

export interface PiCoordinatorOpenSessionFactoryInput extends PiCoordinatorSessionFactoryInput {
  sessionPath: string;
}

export interface PiCoordinatorSessionFactory {
  create(input: PiCoordinatorSessionFactoryInput): Promise<PiCoordinatorSessionResources>;
  open(input: PiCoordinatorOpenSessionFactoryInput): Promise<PiCoordinatorSessionResources>;
  continue(input: PiCoordinatorSessionFactoryInput): Promise<PiCoordinatorSessionResources>;
}

export class PiCoordinatorSessionFactoryError extends Error {
  constructor(
    readonly code: Extract<
      CoordinatorErrorCode,
      'MODEL_NOT_FOUND' | 'MODEL_AUTH_UNAVAILABLE' | 'INVALID_CONFIGURATION' |
      'MODEL_SELECTION_RECOVERY_REQUIRED'
    >,
    message: string,
  ) {
    super(message);
    this.name = 'PiCoordinatorSessionFactoryError';
  }
}

export interface DefaultPiCoordinatorSessionFactoryOptions {
  authPath?: string;
  modelsPath?: string | null;
  temporaryRoot?: string;
  createAgentSession?: (
    options: CreateAgentSessionOptions,
  ) => Promise<CreateAgentSessionResult>;
  createModelRuntime?: (options: CreateModelRuntimeOptions) => Promise<ModelRuntime>;
  createSettingsManager?: (
    cwd: string,
    agentDir: string,
    options: { projectTrusted: boolean },
  ) => SettingsManager;
}

export interface SessionPlaceholderOperations {
  openSession: typeof SessionManager.open;
  stat: (path: string) => BigIntStats;
  read: (path: string) => string;
  unlink: (path: string) => void;
}

const PLACEHOLDER_OPERATIONS: SessionPlaceholderOperations = {
  openSession: (path, directory, cwd) => SessionManager.open(path, directory, cwd),
  stat: (path) => statSync(path, { bigint: true }),
  read: (path) => readFileSync(path, 'utf8'),
  unlink: (path) => unlinkSync(path),
};

/**
 * Pi 会把无 assistant message 的新会话延迟到首次回复再落盘。只读页面不会产生回复，
 * 因此在初始化意图持久化后发布既有 header，再用 SessionManager.open() 保留原身份。
 */
interface PersistedSessionPreparation {
  sessionManager: SessionManager;
  createdPlaceholder?: {
    path: string;
    sessionId: string;
    content: string;
    device: bigint;
    inode: bigint;
  };
}

function preparePersistedSessionManager(
  sessionManager: SessionManager,
  input: Pick<PiCoordinatorSessionFactoryInput, 'cwd' | 'sessionDir'>,
  operations: SessionPlaceholderOperations = PLACEHOLDER_OPERATIONS,
): PersistedSessionPreparation {
  const sessionFile = sessionManager.getSessionFile();
  if (!sessionFile) {
    throw new Error('Pi SessionManager 未提供可持久化的 session path。');
  }
  if (existsSync(sessionFile)) {
    return { sessionManager };
  }

  const preparation: PersistedSessionPreparation = { sessionManager };
  try {
    const descriptor = openSync(sessionFile, 'wx');
    try {
      const stats = fstatSync(descriptor, { bigint: true });
      const content = `${JSON.stringify(sessionManager.getHeader())}\n`;
      preparation.createdPlaceholder = {
        path: sessionFile,
        sessionId: sessionManager.getSessionId(),
        content,
        device: stats.dev,
        inode: stats.ino,
      };
      writeFileSync(descriptor, content, 'utf8');
    } finally {
      closeSync(descriptor);
    }
    preparation.sessionManager = operations.openSession(sessionFile, input.sessionDir, input.cwd);
    const stats = operations.stat(sessionFile);
    if (stats.dev !== preparation.createdPlaceholder!.device ||
      stats.ino !== preparation.createdPlaceholder!.inode ||
      operations.read(sessionFile) !== preparation.createdPlaceholder!.content) {
      throw new Error('Pi 占位文件在准备阶段发生变化。');
    }
    return preparation;
  } catch (error) {
    cleanupIncompletePlaceholder(preparation, operations);
    throw error;
  }
}

export function ensurePersistedSessionManager(
  sessionManager: SessionManager,
  input: Pick<PiCoordinatorSessionFactoryInput, 'cwd' | 'sessionDir'>,
  operations: SessionPlaceholderOperations = PLACEHOLDER_OPERATIONS,
): SessionManager {
  return preparePersistedSessionManager(sessionManager, input, operations).sessionManager;
}

function cleanupIncompletePlaceholder(
  preparation: PersistedSessionPreparation,
  operations: SessionPlaceholderOperations = PLACEHOLDER_OPERATIONS,
): void {
  const placeholder = preparation.createdPlaceholder;
  if (
    !placeholder ||
    preparation.sessionManager.getSessionFile() !== placeholder.path ||
    preparation.sessionManager.getSessionId() !== placeholder.sessionId ||
    preparation.sessionManager.getBranch().length > 0 ||
    !existsSync(placeholder.path)
  ) return;
  try {
    const before = operations.stat(placeholder.path);
    const content = operations.read(placeholder.path);
    const lines = content.split(/\r?\n/u).filter(Boolean);
    if (
      before.dev !== placeholder.device ||
      before.ino !== placeholder.inode ||
      content !== placeholder.content ||
      lines.length !== 1
    ) return;
    const header = JSON.parse(lines[0]!) as { type?: unknown; id?: unknown };
    if (header.type !== 'session' || header.id !== placeholder.sessionId) return;
    const after = operations.stat(placeholder.path);
    if (
      after.dev !== before.dev || after.ino !== before.ino ||
      after.size !== before.size || after.mtimeNs !== before.mtimeNs
    ) return;
    operations.unlink(placeholder.path);
  } catch {
    // 初始化失败时保留原始错误；后续重试仍会重新核验该目录。
  }
}

function runtimeSettings(config: CoordinatorRuntimeConfig) {
  return {
    cacheWarming: 'off' as const,
    retry: { ...config.retry },
    compaction: { ...config.compaction },
    // 图片已由 Multivac 校验。发送时保留原始数据，能力准入以本轮模型目录为准。
    images: { blockImages: false, autoResize: false },
    packages: [],
    extensions: [],
    skills: [],
    prompts: [],
    themes: [],
    defaultTools: [],
  };
}

function settingsDiagnostics(
  settingsManager: SettingsManager,
  code: 'SETTINGS_LOAD_FAILED' | 'SETTINGS_PERSIST_FAILED',
): CoordinatorDiagnostic[] {
  return settingsManager.drainErrors().map((error) => ({
    code,
    message: `Pi ${error.scope} 配置${code === 'SETTINGS_LOAD_FAILED' ? '读取' : '持久化'}失败${error.path ? `：${error.path}` : ''}。`,
  }));
}

function appendUniqueDiagnostics(
  target: CoordinatorDiagnostic[],
  additions: readonly CoordinatorDiagnostic[],
): void {
  const existing = new Set(target.map((diagnostic) => JSON.stringify(diagnostic)));
  for (const diagnostic of additions) {
    const key = JSON.stringify(diagnostic);
    if (!existing.has(key)) {
      target.push(diagnostic);
      existing.add(key);
    }
  }
}

export function thinkingLevelDiagnostic(
  requested: CoordinatorThinkingLevel,
  actual: CoordinatorThinkingLevel,
): CoordinatorDiagnostic | undefined {
  if (requested === actual) {
    return undefined;
  }

  return {
    code: 'THINKING_LEVEL_ADJUSTED',
    message: `请求的 thinking level ${requested} 已按模型能力调整为 ${actual}。`,
    requestedThinkingLevel: requested,
    actualThinkingLevel: actual,
  };
}

export async function createCoordinatorSettingsManager(
  input: PiCoordinatorSessionFactoryInput,
  createSettingsManager: NonNullable<
    DefaultPiCoordinatorSessionFactoryOptions['createSettingsManager']
  > = (cwd, agentDir, options) => SettingsManager.create(cwd, agentDir, options),
): Promise<{ settingsManager: SettingsManager; diagnostics: CoordinatorDiagnostic[] }> {
  const settingsManager = createSettingsManager(input.cwd, input.agentDir, {
    projectTrusted: false,
  });
  const diagnostics = settingsDiagnostics(settingsManager, 'SETTINGS_LOAD_FAILED');

  // Pi 从全局层读取预热模式，不读取 applyOverrides。仅覆盖本会话的读取入口，不写入全局配置。
  settingsManager.getCacheWarmingMode = () => 'off';
  settingsManager.applyOverrides(runtimeSettings(input.config));

  await settingsManager.flush();
  appendUniqueDiagnostics(
    diagnostics,
    settingsDiagnostics(settingsManager, 'SETTINGS_PERSIST_FAILED'),
  );

  return { settingsManager, diagnostics };
}

/** 默认 factory 只装配 Pi 服务，所有会话执行、队列、重试和压缩仍由 Pi 自己管理。 */
export class DefaultPiCoordinatorSessionFactory implements PiCoordinatorSessionFactory {
  private readonly createPiAgentSession: NonNullable<
    DefaultPiCoordinatorSessionFactoryOptions['createAgentSession']
  >;
  private readonly createModelRuntime: NonNullable<
    DefaultPiCoordinatorSessionFactoryOptions['createModelRuntime']
  >;
  private readonly createSettingsManager: NonNullable<
    DefaultPiCoordinatorSessionFactoryOptions['createSettingsManager']
  >;

  constructor(private readonly options: DefaultPiCoordinatorSessionFactoryOptions = {}) {
    this.createPiAgentSession = options.createAgentSession ?? createAgentSession;
    this.createModelRuntime = options.createModelRuntime ?? (async (runtimeOptions) => {
      await securePiAuthFile(runtimeOptions.authPath!);
      return createPiModelRuntime(runtimeOptions);
    });
    this.createSettingsManager =
      options.createSettingsManager ??
      ((cwd, agentDir, settingsOptions) =>
        SettingsManager.create(cwd, agentDir, settingsOptions));
  }

  create(input: PiCoordinatorSessionFactoryInput): Promise<PiCoordinatorSessionResources> {
    return serializeSessionOperation(input, () => this.createFromSessionManager(
      input,
      input.protectedTranscripts?.forSession(input.assistantSessionId ?? '')
        ? protectedPiSession(input.protectedTranscripts, input.assistantSessionId!, join(input.sessionDir!, `protected-${input.assistantSessionId}.jsonl`), input.cwd, false)
        : SessionManager.create(input.cwd, input.sessionDir),
      !input.protectedTranscripts?.forSession(input.assistantSessionId ?? ''),
      false,
    ));
  }

  open(input: PiCoordinatorOpenSessionFactoryInput): Promise<PiCoordinatorSessionResources> {
    return this.createFromSessionManager(
      input,
      input.protectedTranscripts?.has(input.sessionPath)
        ? protectedPiSession(input.protectedTranscripts, input.assistantSessionId!, input.sessionPath, input.cwd, true)
        : SessionManager.open(input.sessionPath, input.sessionDir, input.cwd),
      false,
      true,
    );
  }

  /**
   * 只供全局 Multivac 使用：接续 sessionDir 中最近的、会话头 cwd 与 input.cwd 一致的 session，
   * 没有时新建。工作会话不走这条路径。
   */
  async continue(input: PiCoordinatorSessionFactoryInput): Promise<PiCoordinatorSessionResources> {
    return serializeSessionOperation(input, () => this.continueUnlocked(input));
  }

  private async continueUnlocked(
    input: PiCoordinatorSessionFactoryInput,
  ): Promise<PiCoordinatorSessionResources> {
    const sessionManager = SessionManager.continueRecent(input.cwd, input.sessionDir);
    const sessionFile = sessionManager.getSessionFile();
    const resumedExistingSession = Boolean(sessionFile && existsSync(sessionFile));
    const historicalModel = resumedExistingSession
      ? buildSessionContext(sessionManager.getBranch()).model
      : null;
    const recoveredConfig = resumedExistingSession && input.resolveRecoveredSessionConfig
      ? await input.resolveRecoveredSessionConfig({
          harness: PI_HARNESS,
          runtimeSessionId: sessionManager.getSessionId(),
          runtimeSessionRef: sessionFile!,
        })
      : null;
    if (resumedExistingSession && input.resolveRecoveredSessionConfig && !recoveredConfig) {
      throw new PiCoordinatorSessionFactoryError(
        'MODEL_SELECTION_RECOVERY_REQUIRED',
        historicalModel
          ? 'Pi 历史只有 provider/modelId，缺少受控协议和端点恢复记录。'
          : 'Pi session 缺少模型选择恢复记录。',
      );
    }
    if (recoveredConfig && historicalModel && (
      recoveredConfig.model.provider !== historicalModel.provider ||
      recoveredConfig.model.modelId !== historicalModel.modelId
    )) {
      throw new PiCoordinatorSessionFactoryError(
        'MODEL_SELECTION_RECOVERY_REQUIRED',
        'Pi 历史模型与初始化意图记录不一致。',
      );
    }
    const config = resumedExistingSession
      ? recoveredConfig ?? (historicalModel
        ? {
            ...input.config,
            model: {
              ...input.config.model,
              provider: historicalModel.provider,
              modelId: historicalModel.modelId,
            },
          }
        : input.config)
      : input.resolveNewSessionConfig
        ? await input.resolveNewSessionConfig()
        : input.config;
    return this.createFromSessionManager(
      { ...input, config },
      sessionManager,
      true,
      resumedExistingSession,
    );
  }

  private async createFromSessionManager(
    input: PiCoordinatorSessionFactoryInput,
    sessionManager: SessionManager,
    ensurePersisted: boolean,
    resumedExistingSession: boolean,
  ): Promise<PiCoordinatorSessionResources> {
    let preparation: PersistedSessionPreparation = { sessionManager };
    let createdAgentSession: CreateAgentSessionResult['session'] | undefined;
    let taskTools: NativeTaskTools | undefined;
    if (input.taskExecution && !input.taskLease) throw new Error('任务执行租约尚未接入。');
    const lifecycle = input.taskExecution ? new TaskToolLifecycle(input.taskLease!) : undefined;
    let unsubscribeExecutionDiagnostics: (() => void) | undefined;
    let appliedModelConfig = input.config.model;
    try {
      const { settingsManager, diagnostics } = await createCoordinatorSettingsManager(
        input,
        this.createSettingsManager,
      );
      const source = input.config.model.source ?? 'base';
      const selected = input.config.model;
      const nativeEndpointRequested = selected.endpointMode === 'pi-native-dynamic';
      if ((source !== 'base' && source !== 'controlled') ||
        (source === 'base' && selected.profileId !== undefined) ||
        (selected.endpointMode !== undefined && selected.endpointMode !== 'fixed' && !nativeEndpointRequested) ||
        (nativeEndpointRequested && (source !== 'base' ||
          !isPiNativeDynamicEndpoint(selected.protocol) ||
          selected.endpoint === undefined || selected.resolvedEndpoint !== null)) ||
        (selected.protocol !== undefined && !safeModelProtocol(selected.protocol)) ||
        (selected.endpoint != null && !safeModelEndpoint(selected.endpoint)) ||
        (selected.resolvedEndpoint !== undefined && !nativeEndpointRequested && !safeModelEndpoint(selected.resolvedEndpoint)) ||
        (source === 'controlled' && (
          !selected.profileId?.trim() || !selected.resolvedEndpoint ||
          !['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'].includes(selected.protocol ?? '')
        ))) {
        throw new PiCoordinatorSessionFactoryError('INVALID_CONFIGURATION', '模型配置来源或关联字段无效。');
      }
      let binding = { runtime: await this.createRuntimeForConfig(input), selection: selected };
      const host = !input.config.readingOnly && input.assistantSessionId ? input.internalTools?.nativeSearch : undefined;
      let subscriber: { active: () => boolean; publish: (event: SearchActivity) => void } | undefined;
      // SDK stream 与 setter 共用同一代理；切换运行配置不重建会话或触碰消息。
      const recordedRuntime = usageModelRuntime(
        observedModelRuntime(() => binding.runtime, input.assistantSessionId ?? sessionManager.getSessionId(), input.executionDiagnostics, () => {
          const current = subscriber;
          if (!host || !current?.active() || !createdAgentSession || createdAgentSession.isCompacting) return;
          return { host, piSessionId: sessionManager.getSessionId(), selection: binding.selection,
            activeTools: createdAgentSession.getActiveToolNames(), publish: event => { if (subscriber === current) current.publish(event); } };
        }),
        input.assistantSessionId ?? sessionManager.getSessionId(), sessionManager.getSessionId(), input.usageRecorder,
        // 手动压缩、自动压缩及分支摘要共用 Pi 的状态；按请求开始时的状态记账。
        () => createdAgentSession?.isCompacting ? 'compaction' : 'conversation',
      );
      const prefix = input.config.readingOnly ? undefined : claudeCompactionPrefix(
        recordedRuntime, sessionManager.getSessionId(), () => JSON.stringify(input.projectDirectories?.() ?? []),
      );
      const modelRuntime = prefix?.runtime ?? recordedRuntime;
      const model = modelRuntime.getModel(input.config.model.provider, input.config.model.modelId);

      if (!model) {
        throw new PiCoordinatorSessionFactoryError(
          'MODEL_NOT_FOUND',
          `未找到模型 ${input.config.model.provider}/${input.config.model.modelId}。`,
        );
      }

      if (model.provider !== selected.provider || model.id !== selected.modelId ||
        (selected.protocol && model.api !== selected.protocol) ||
        (selected.endpoint && !(source === 'base' && isPiNativeDynamicEndpoint(model.api)) &&
          (!safeModelEndpoint(model.baseUrl) ||
          !equalModelEndpoints(model.baseUrl, selected.endpoint)))) {
        throw new PiCoordinatorSessionFactoryError(
          'INVALID_CONFIGURATION',
          'Pi 最终模型的协议或端点与固定模型选择不一致。',
        );
      }

      if (!modelRuntime.hasConfiguredAuth(model.provider) && !resumedExistingSession) {
        throw new PiCoordinatorSessionFactoryError(
          'MODEL_AUTH_UNAVAILABLE',
          `模型提供方 ${model.provider} 没有可用认证。`,
        );
      }
      let resolved: PiResolvedRequestEndpoint | undefined;
      try {
        resolved = await resolvePiRequestEndpoint(
          modelRuntime, model, source === 'controlled' ? selected.endpoint ?? null : null,
          source,
        );
      } catch {
        throw new PiCoordinatorSessionFactoryError(
          'INVALID_CONFIGURATION', 'Pi 认证解析后的端点与固定模型选择不一致。',
        );
      }
      if (!resolved) {
        if (!resumedExistingSession || selected.resolvedEndpoint === undefined) {
          throw new PiCoordinatorSessionFactoryError('MODEL_AUTH_UNAVAILABLE', 'Pi 当前无法解析有效模型认证。');
        }
        // 认证失效的既有会话仍可只读恢复；不新发请求、不改变固定端点来源。
        resolved = selected.endpointMode === 'pi-native-dynamic'
          ? { mode: 'pi-native-dynamic', endpoint: null, fallback: selected.endpoint ?? null }
          : { mode: 'fixed', endpoint: selected.resolvedEndpoint! };
      }
      if ((selected.endpointMode !== undefined && selected.endpointMode !== resolved.mode) ||
        (nativeEndpointRequested && resolved.mode === 'pi-native-dynamic' &&
          (selected.endpoint === null ? resolved.fallback !== null :
            resolved.fallback === null || !equalModelEndpoints(selected.endpoint!, resolved.fallback))) ||
        (selected.resolvedEndpoint && (resolved.mode !== 'fixed' ||
          !equalModelEndpoints(resolved.endpoint, selected.resolvedEndpoint)))) {
        throw new PiCoordinatorSessionFactoryError(
          'INVALID_CONFIGURATION', 'Pi 认证解析后的端点与固定模型选择不一致。',
        );
      }
      if (!safeModelProtocol(model.api) || (resolved.mode === 'fixed' && !safeModelEndpoint(model.baseUrl))) {
        throw new PiCoordinatorSessionFactoryError('INVALID_CONFIGURATION', 'Pi 模型的协议或目录端点不安全。');
      }
      appliedModelConfig = {
        ...selected,
        source,
        protocol: model.api,
        endpoint: resolved.mode === 'pi-native-dynamic'
          ? resolved.fallback : source === 'controlled' ? selected.endpoint ?? null : model.baseUrl,
        resolvedEndpoint: resolved.endpoint,
        ...(resolved.mode === 'pi-native-dynamic' ? { endpointMode: resolved.mode } : {}),
      };

      binding = { runtime: binding.runtime, selection: appliedModelConfig };
      if (host) input.internalTools?.bindLocalSearch?.(() => Boolean(subscriber && !nativeCandidate(binding.selection)));
      if (input.config.analysisOnly && !input.config.readingOnly) throw new Error('分析会话必须使用只读运行时。');
      const readOnlyTools = input.config.analysisOnly ? ANALYSIS_TOOL_NAMES : READING_PAGE_TOOL_NAMES;
      if (input.config.readingOnly && input.internalTools?.specs.some(spec => !readOnlyTools.includes(spec.name) || spec.effect !== 'query')) {
        throw new Error(input.config.analysisOnly ? '分析助手只允许注入已声明的只读工具。' : '书伴只允许注入相邻页只读工具。');
      }
      let turnInstructions: string | undefined;
      const guardedFiles = !input.config.readingOnly && !input.taskIsolation;
      const toolBoundary: ToolBoundaryExtensionOptions = {
        cwd: input.cwd,
        ...(input.config.subagent ? { subagent: input.config.subagent } : {}),
        ...(input.toolGuard ? { guard: input.toolGuard } : {}),
        readingOnly: input.config.readingOnly,
        analysisOnly: input.config.analysisOnly,
        ...(input.taskExecution ? { assertExecution: () => input.taskLease!('check', 'file-check', 0) } : {}),
        ...(guardedFiles ? { fileExecutionGuarded: true } : {}),
        ...(guardedFiles && input.projectDirectories ? { projectDirectories: input.projectDirectories } : {}),
        ...(input.authorizeOutsideAccess ? { authorizeOutsideAccess: input.authorizeOutsideAccess } : {}),
        ...(guardedFiles && input.bashAuthorization && !input.config.subagent ? { bashAuthorization: true } : {}),
        internalTools: { ...internalToolBoundary(input.internalTools?.specs ?? []), ...(input.skills ? { skill_load: 'query' as const, skill_resource: 'manage' as const } : {}) },
      };
      const resourceLoader = await createControlledResourceLoader({
        ...(input.skills ? { skills: input.skills } : {}),
        settingsManager,
        getTurnInstructions: () => turnInstructions,
        ...(prefix ? { beforeCompact: prefix.beforeCompact } : {}),
        systemPrompt: input.config.systemPrompt,
        ...(input.config.dynamicSystemPrompt ? { dynamicSystemPrompt: input.config.dynamicSystemPrompt } : {}),
        authorizedContext: input.config.authorizedContext,
        retry: input.config.retry,
        compaction: input.config.compaction,
        readingOnly: input.config.readingOnly,
        taskIsolation: input.taskIsolation,
        // 目录边界以本次传入的会话工作目录为准，创建与恢复都经过这里。
        toolBoundary,
        ...(input.internalTools ? { internalTools: input.internalTools.specs } : {}),
      });
      appendUniqueDiagnostics(
        diagnostics,
        settingsDiagnostics(settingsManager, 'SETTINGS_LOAD_FAILED'),
      );
      settingsManager.applyOverrides(runtimeSettings(input.config));
      await settingsManager.flush();
      appendUniqueDiagnostics(
        diagnostics,
        settingsDiagnostics(settingsManager, 'SETTINGS_PERSIST_FAILED'),
      );

      if (input.persistModelSelectionRecovery) {
        // 意图先可靠落盘，之后才允许 header 与 SDK 初始化记录发布到 sessions 目录。
        await input.persistModelSelectionRecovery({
          harness: PI_HARNESS,
          runtimeSessionId: sessionManager.getSessionId(),
          runtimeSessionRef: sessionManager.getSessionFile()!,
          model: appliedModelConfig,
        });
      }
      preparation = ensurePersisted
        ? preparePersistedSessionManager(sessionManager, input)
        : { sessionManager };
      const internalToolNames = [...(input.internalTools?.specs.map((spec) => spec.name) ?? []), ...(input.skills?.definitions.map(t=>t.name) ?? [])];
      taskTools = input.taskIsolation ? await NativeTaskTools.create(input.cwd, [input.agentDir, ...(input.sessionDir ? [input.sessionDir] : []), ...(input.taskProtectedPaths ?? [])], input.taskLease) : undefined;
      const managedBash = !input.config.readingOnly && (!input.config.subagent || input.config.subagent.mode === 'execute') && input.bashProcesses && input.assistantSessionId
        ? managedBashTool(input.assistantSessionId, input.cwd, input.bashProcesses, taskTools) : undefined;
      const files = guardedFiles ? createBoundaryFileTools(toolBoundary).filter(tool => !input.config.subagent || input.config.subagent.mode !== 'read' || tool.name === 'read') : [];
      const searches = input.config.subagent ? createBoundarySearchTools(toolBoundary) : [];
      const builtinNames = input.config.subagent ? ['read', 'grep', 'find', 'ls', ...(input.config.subagent.mode !== 'read' ? ['edit', 'write'] : []), ...(input.config.subagent.mode === 'execute' ? ['bash'] : [])] : [...COORDINATOR_TOOL_ALLOWLIST];
      const tracked = [...files, ...searches, ...(input.skills?.definitions ?? [])].map(tool => lifecycle ? lifecycle.wrap(tool) : tool);
      const customTools = [...tracked, ...(taskTools?.definitions().filter(tool => !managedBash || tool.name !== 'bash') ?? []), ...(managedBash ? [managedBash] : []), ...(input.internalTools?.definitions ?? [])];
      if (input.skills) {
        // Skill 单文件脚本的共同限制保持不变，任务额外使用原 Run 租约。
        input.skills.bindExecutor(async (executable,args,options) => {
          if (taskTools) return taskTools.execute(executable,args,{...options,fenced:true});
          const isolated=await NativeTaskTools.create(input.cwd,[input.agentDir,...(input.taskProtectedPaths??[])], input.taskLease);
          try { return await isolated.execute(executable,args,{...options, ...(input.taskExecution ? { fenced: true } : {})}); } finally { isolated.dispose(); }
        });
      }
      const result = await this.createPiAgentSession({
        cwd: input.cwd,
        agentDir: input.agentDir,
        modelRuntime,
        model,
        // 既有 Pi transcript 的等级优先；显式传入初始等级会覆盖 SDK 历史恢复。
        ...(resumedExistingSession
          ? preparation.sessionManager.getBranch().some((entry) => entry.type === 'thinking_level_change')
            ? { thinkingLevel: buildSessionContext(preparation.sessionManager.getBranch()).thinkingLevel as CoordinatorThinkingLevel }
            : {}
          : { thinkingLevel: input.config.model.thinkingLevel }),
        settingsManager,
        sessionManager: preparation.sessionManager,
        resourceLoader,
        // allowlist 之外只启用本会话注入的内部工具；没有注入时 Pi 中就没有它们。
        tools: input.config.readingOnly ? internalToolNames : [...builtinNames, ...internalToolNames],
        ...(customTools.length ? { customTools } : {}),
      });
      createdAgentSession = result.session;
      retryGatewayTransientErrors(result.session);
      if (input.executionDiagnostics && input.assistantSessionId) {
        const diagnostics = input.executionDiagnostics, sessionId = input.assistantSessionId;
        unsubscribeExecutionDiagnostics = result.session.subscribe(event => diagnostics.agentEvent(sessionId, event as unknown as { type: string; [key: string]: unknown }));
      }
      if (input.persistModelSelectionRecovery && (
        result.session.sessionId !== sessionManager.getSessionId() ||
        result.session.sessionFile !== sessionManager.getSessionFile()
      )) {
        throw new PiCoordinatorSessionFactoryError(
          'INVALID_CONFIGURATION',
          'Pi SDK 返回的 session 身份与初始化意图不一致。',
        );
      }

      if (result.modelFallbackMessage) {
        diagnostics.push({ code: 'MODEL_FALLBACK', message: result.modelFallbackMessage });
      }

      const thinkingDiagnostic = thinkingLevelDiagnostic(
        input.config.model.thinkingLevel,
        result.session.thinkingLevel,
      );
      if (thinkingDiagnostic) {
        appendUniqueDiagnostics(diagnostics, [thinkingDiagnostic]);
      }

      const activeToolNames = result.session.getActiveToolNames().sort();
      const expectedToolNames = input.config.readingOnly ? [...internalToolNames].sort() : [...builtinNames, ...internalToolNames].sort();
      if (activeToolNames.join('\0') !== expectedToolNames.join('\0')) {
        throw new PiCoordinatorSessionFactoryError(
          'INVALID_CONFIGURATION',
          'Pi 实际启用工具与协调助手工具 allowlist 不一致。',
        );
      }

      const session: PiCoordinatorAgentSession = {
        get sessionId() {
          return result.session.sessionId;
        },
        get sessionFile() {
          return result.session.sessionFile;
        },
        get model() {
          return result.session.model;
        },
        get thinkingLevel() {
          return result.session.thinkingLevel;
        },
        get isStreaming() {
          return result.session.isStreaming;
        },
        get isIdle() { return result.session.isIdle && !result.session.isRetrying; },
        taskToolsStopped: () => lifecycle ? lifecycle.stopped : taskTools?.processesStopped ?? false,
        getActiveBranch: () => result.session.sessionManager.getBranch(),
        getContextUsage: () => result.session.getContextUsage(),
        estimateContextTokens: () => {
          const { tools, messages } = result.session.agent.state;
          const systemPrompt = result.session.systemPrompt;
          // 与 Pi 消息估算同一口径：字符数 / 4。
          const promptChars = systemPrompt.length + tools.reduce((sum, tool) =>
            sum + tool.name.length + tool.description.length + JSON.stringify(tool.parameters).length, 0);
          return Math.ceil(promptChars / 4) + messages.reduce((sum, message) => sum + (message.role === 'system' ? 0 : estimateTokens(message)), 0);
        },
        compactContext: operation => compactPiContext(result.session, operation),
        prompt: (text, options) => result.session.prompt(text, options),
        steer: async (text, images) => {
          if (await result.session.steer(text, images) === 'handled') throw new Error('Pi 未将消息加入 steer 队列。');
        },
        followUp: async (text, images) => {
          if (await result.session.followUp(text, images) === 'handled') throw new Error('Pi 未将消息加入 followUp 队列。');
        },
        sendCustomMessage: (message, options) =>
          result.session.sendCustomMessage(message, options),
        abort: () => result.session.abort(),
        subscribe: (listener) => result.session.subscribe(listener),
        getActiveToolNames: () => result.session.getActiveToolNames(),
        applyTurnConfig: (model, level, instructions) => {
          const agent = result.session.agent;
          const previous = { model: agent.state.model, thinkingLevel: agent.state.thinkingLevel, instructions: turnInstructions };
          const restore = () => {
            turnInstructions = previous.instructions;
            agent.state.model = previous.model;
            agent.state.thinkingLevel = previous.thinkingLevel;
            // Pi 可能从临时助手回复恢复模型，也会在发送前记录临时推理等级。
            // 仅补写与原选择不一致的记录，保证落盘对账与重开都能恢复原选择。
            const sessionManager = result.session.sessionManager;
            const persisted = buildSessionContext(sessionManager.getBranch());
            if (previous.model && (persisted.model?.provider !== previous.model.provider || persisted.model.modelId !== previous.model.id)) {
              sessionManager.appendModelChange(previous.model.provider, previous.model.id);
            }
            if (persisted.thinkingLevel !== previous.thinkingLevel) {
              sessionManager.appendThinkingLevelChange(previous.thinkingLevel);
            }
          };
          // 只临时更新 Agent 的模型与推理等级。受控扩展在 before_agent_start 投影本轮指令。
          try {
            turnInstructions = instructions || undefined;
            agent.state.model = model;
            agent.state.thinkingLevel = level;
          } catch (error) { restore(); throw error; }
          return restore;
        },
        setModel: (model) => result.session.setModel(model),
        setThinkingLevel: (level) => result.session.setThinkingLevel(level),
        getAvailableThinkingLevels: () => result.session.getAvailableThinkingLevels(),
        dispose: () => { unsubscribeExecutionDiagnostics?.(); lifecycle?.dispose(); taskTools?.dispose(); result.session.dispose(); },
      };

      return {
        session,
        modelRuntime,
        diagnostics,
        resumedExistingSession,
        appliedModelConfig,
        subscribeSearch: (active, publish) => {
          subscriber = { active, publish };
          return () => { subscriber = undefined; };
        },
        prepareModel: async (config) => {
          const candidate = await this.createRuntimeForConfig({ ...input, config: { ...input.config, model: config } });
          const next = candidate.getModel(config.provider, config.modelId);
          if (!next || (config.protocol && next.api !== config.protocol)) {
            throw new PiCoordinatorSessionFactoryError('MODEL_NOT_FOUND', 'Pi 当前未找到目标模型或协议不一致。');
          }
          const [auth, available] = await Promise.all([
            candidate.checkAuth(next.provider), candidate.getAvailable(next.provider),
          ]);
          if (!auth || !available.some((item) => item.id === next.id && item.api === next.api)) {
            throw new PiCoordinatorSessionFactoryError('MODEL_AUTH_UNAVAILABLE', 'Pi 当前未将目标模型判定为已认证且可用。');
          }
          const source = config.source ?? 'base';
          const resolved = await resolvePiRequestEndpoint(candidate, next, source === 'controlled' ? config.endpoint ?? null : null, source);
          if (!resolved || !safeModelProtocol(next.api) ||
            (config.resolvedEndpoint && (resolved.mode !== 'fixed' || !equalModelEndpoints(resolved.endpoint, config.resolvedEndpoint)))) {
            throw new PiCoordinatorSessionFactoryError('INVALID_CONFIGURATION', 'Pi 目标模型的实际端点与选择快照不一致。');
          }
          const previous = binding;
          const selection = { ...config, protocol: next.api, resolvedEndpoint: resolved.endpoint };
          return {
            model: next,
            config: selection,
            activate: () => { prefix?.reset(); binding = { runtime: candidate, selection }; },
            rollback: () => { prefix?.reset(); binding = previous; },
          };
        },
      };
    } catch (error) {
      unsubscribeExecutionDiagnostics?.();
      taskTools?.dispose();
      try {
        createdAgentSession?.dispose();
      } catch {
        // 不用 dispose 的次生异常覆盖初始化失败事实。
      }
      cleanupIncompletePlaceholder(preparation);
      throw error;
    }
  }

  private async createRuntimeForConfig(
    input: PiCoordinatorSessionFactoryInput,
  ): Promise<ModelRuntime> {
    return createPiRequestRuntime(input.config.model, { agentDir: input.agentDir, authPath: this.options.authPath,
      modelsPath: this.options.modelsPath, temporaryRoot: this.options.temporaryRoot }, this.createModelRuntime);
  }
}
