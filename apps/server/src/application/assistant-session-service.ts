import type { ImageService } from './image-service.js';
import type {
  AssistantApiErrorCode,
  AssistantMessageView,
  AssistantPageState,
  AssistantPageStatePut,
  AssistantSessionPageResponse,
  AssistantSessionQuery,
  AssistantStreamingMessageView,
  AssistantToolExecutionDetail,
  AssistantToolExecutionListResponse,
  AssistantToolExecutionQuery,
  CoordinatorRuntimeConfig,
  CoordinatorSessionBinding,
  WorkingDirectory,
} from '@multivac/contracts';
import {
  ASSISTANT_SESSION_DEFAULT_LIMIT,
  ASSISTANT_TOOL_LIST_DEFAULT_LIMIT,
  ASSISTANT_TOOL_SNAPSHOT_MAX_ITEMS,
  GLOBAL_ASSISTANT_SESSION_ID,
} from '@multivac/contracts';
import {
  AssistantPageStateRevisionConflictError,
  type AssistantPageStateRepository,
  type AssistantSessionBindingRepository,
} from '../modules/sessions/assistant-session.js';
import type { CoordinatorAdapter, CoordinatorInternalTools, CreateCoordinatorSessionInput } from '../modules/sessions/coordinator-adapter.js';
import type {
  AssistantCommandAnchor,
  AssistantEventRepository,
} from '../modules/sessions/assistant-turn.js';
import type { AssistantCommandRepository } from '../modules/sessions/assistant-turn.js';
import { toolExecutionDetail, toolExecutionView } from './assistant-tool-executions.js';
import type { ModelSelectionRecoveryRepository } from '../modules/sessions/model-selection-recovery.js';
import { ModelSettingsServiceError } from '../modules/model-settings/model-settings.js';
import type { SessionSelectionRepository, StoredSessionSelection } from '../modules/sessions/session-model-selection.js';
import { sameSessionModelConfig } from '../modules/sessions/session-model-selection.js';
import type { MessageFileSources } from './message-file-sources.js';
import { WorkingDirectoryUnavailableError } from './session-working-directories.js';

export class AssistantSessionServiceError extends Error {
  readonly workingDirectoryUnavailable: boolean;
  readonly workingDirectoryPath?: string;

  constructor(
    readonly code: AssistantApiErrorCode,
    message: string,
    options?: { workingDirectoryUnavailable?: boolean; workingDirectoryPath?: string },
  ) {
    super(message);
    this.name = 'AssistantSessionServiceError';
    this.workingDirectoryUnavailable = options?.workingDirectoryUnavailable === true;
    if (options?.workingDirectoryPath !== undefined) this.workingDirectoryPath = options.workingDirectoryPath;
  }
}

export interface AssistantSessionServiceOptions {
  archived?: boolean;
  creationPurpose?: CreateCoordinatorSessionInput['purpose'];
  adapter: CoordinatorAdapter;
  bindingRepository: AssistantSessionBindingRepository;
  pageStateRepository: AssistantPageStateRepository;
  allowDailyDraft?: () => boolean;
  runtimeConfig: CoordinatorRuntimeConfig;
  /** 栈式子会话首次初始化必须与创建快照一致；恢复既有绑定时忽略。 */
  initialModel?: CoordinatorRuntimeConfig['model'];
  /**
   * 读取会话记录中的工作目录（类型 + 绝对路径）并确保目录存在。每次创建或恢复 Pi 会话前调用，
   * 不缓存：记录中的工作目录更新后，重建运行时即按新目录执行。
   */
  resolveWorkingDirectory: () => WorkingDirectory;
  resolveNewSessionRuntimeConfig?: () => Promise<CoordinatorRuntimeConfig>;
  eventRepository?: AssistantEventRepository;
  commandRepository?: AssistantCommandRepository;
  assistantSessionId?: string;
  modelSelectionRecoveryRepository?: ModelSelectionRecoveryRepository;
  selectionRepository?: SessionSelectionRepository;
  /**
   * 会话类型：coordinator 首次初始化时接续目录中最近的 Pi session；
   * work 是用户新建的工作会话，首次初始化总是新建独立的 Pi session。
   */
  kind?: 'coordinator' | 'work';
  fileSources?: MessageFileSources;
  images?: ImageService;
  attachments?: Pick<import('./task-attachment-service.js').TaskAttachmentService, 'messageDraft' | 'sendMessageDraft' | 'projectMessageAttachments'>;
  /** Pi session 文件目录；缺省使用适配器的默认目录。 */
  sessionDir?: string;
  /** 服务端内部工具：按会话种类注入对应集合。每次创建与恢复 Pi 会话都注入同一组。 */
  internalTools?: CoordinatorInternalTools;
  now?: () => string;
  onInitialized?: () => void;
}

/** 编排单个会话的绑定恢复、只读分页和页面现场。 */
export class AssistantSessionService {
  private fileSourceRoot: string | null = null;
  private lastCapturedBranchKey: string | null = null;

  seedFileSources(): void {
    if (!this.options.fileSources) return;
    const snapshot = this.options.adapter.readActiveBranch(this.assistantSessionId);
    if (!snapshot.ok) return;
    this.fileSourceRoot = this.options.resolveWorkingDirectory().path;
    // 升级前的历史没有可靠的当时目录，不从当前目录补造来源。
    this.options.fileSources.seed(this.assistantSessionId, snapshot.value.messages);
  }

  captureFileSources(existingSnapshot?: { runtimeSessionId: string; leafEntryId: string | null; messages: readonly AssistantMessageView[] }): void {
    if (!this.options.fileSources || !this.fileSourceRoot) return;
    const value = existingSnapshot ?? (() => {
      const snapshot = this.options.adapter.readActiveBranch(this.assistantSessionId);
      return snapshot.ok ? snapshot.value : undefined;
    })();
    if (!value) return;
    const branchKey = `${this.fileSourceRoot}|${value.runtimeSessionId}|${value.leafEntryId ?? ''}|${value.messages.length}`;
    if (branchKey === this.lastCapturedBranchKey) return;
    this.options.fileSources.capture(this.assistantSessionId, this.fileSourceRoot, value.messages);
    for (const message of value.messages.slice(-20)) {
      const projected = this.options.fileSources.project(this.assistantSessionId, message);
      if (projected.imageIds?.length || projected.fileReferences?.some(reference => reference.kind === 'image')) void this.options.images?.projectMessage(this.assistantSessionId, projected, () => this.options.adapter.readImageContents(this.assistantSessionId, message.runtimeEntryId)).catch(() => {});
    }
    this.lastCapturedBranchKey = branchKey;
  }
  private readonly assistantSessionId: string;
  private readonly now: () => string;
  private initialization: Promise<CoordinatorSessionBinding> | undefined;
  private closed = false;
  private sessionPageCache: { key: string; response: AssistantSessionPageResponse } | undefined;

  constructor(private readonly options: AssistantSessionServiceOptions) {
    this.assistantSessionId = options.assistantSessionId ?? GLOBAL_ASSISTANT_SESSION_ID;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  initialize(): Promise<CoordinatorSessionBinding> {
    // 运行时已释放（归档、归入项目）：不再为它建立 Pi 会话，调用方重新取得运行时即可。
    if (this.closed) {
      return Promise.reject(new AssistantSessionServiceError('ASSISTANT_SESSION_UNAVAILABLE', '会话运行时已释放，请重试。'));
    }
    this.initialization ??= this.initializeOnce().then((binding) => {
      this.options.onInitialized?.();
      return binding;
    }).catch((error: unknown) => {
      this.initialization = undefined;
      if (error instanceof ModelSettingsServiceError && error.code === 'DEFAULT_MODEL_UNAVAILABLE') {
        throw new AssistantSessionServiceError('DEFAULT_MODEL_UNAVAILABLE', error.message);
      }
      throw error;
    });
    return this.initialization;
  }

  /** 等待进行中的初始化落定（成功或失败都算）；没有进行中的初始化时立即完成，不会发起初始化。 */
  async settleInitialization(): Promise<void> {
    await this.initialization?.catch(() => undefined);
  }

  /** 常驻会话空闲且持有操作锁时，只释放执行器，下次按原绑定重新装配工具。 */
  invalidateTools(): void {
    this.options.adapter.disposeSession(this.assistantSessionId);
    this.initialization = undefined;
  }

  /** 运行时释放后调用：之后不再初始化。 */
  close(): void {
    this.closed = true;
  }

  async getSessionPage(query: AssistantSessionQuery): Promise<AssistantSessionPageResponse> {
    const { binding, live, cwd } = await this.initializeForRead();
    // 以下读取均同步执行：正文快照、历史与 cursor 属于同一事件循环窗口。
    const eventCursor = this.options.eventRepository?.latestCursor() ?? '0';
    const snapshot = live
      ? this.options.adapter.readActiveBranch(this.assistantSessionId)
      : this.options.adapter.readPersistedHistory(
          { harness: binding.harness, runtimeSessionId: binding.runtimeSessionId, runtimeSessionRef: binding.runtimeSessionRef },
          cwd ?? binding.runtimeSessionRef,
          this.assistantSessionId,
        );
    if (!snapshot.ok) {
      throw new AssistantSessionServiceError(
        'ASSISTANT_SESSION_UNAVAILABLE',
        'Multivac 会话当前不可读取。',
      );
    }
    if (snapshot.value.runtimeSessionId !== binding.runtimeSessionId) {
      throw new AssistantSessionServiceError(
        'ASSISTANT_SESSION_BINDING_MISMATCH',
        'Multivac active branch 与已保存绑定不一致。',
      );
    }

    if (live) this.captureFileSources(snapshot.value);
    const messages = snapshot.value.messages;
    const eventRepoWithVersion = this.options.eventRepository as (AssistantEventRepository & { readVersion?: (sessionId: string) => string | undefined }) | undefined;
    const dbVersion = eventRepoWithVersion?.readVersion?.(this.assistantSessionId);
    const lastMessage = messages.at(-1);
    const pageCacheKey = dbVersion !== undefined
      ? `${dbVersion}|${binding.runtimeSessionId}|${snapshot.value.leafEntryId ?? ''}|${messages.length}|${lastMessage?.runtimeEntryId ?? ''}|${lastMessage?.text.length ?? 0}|${query.before ?? ''}|${query.limit ?? ''}`
      : undefined;
    if (pageCacheKey !== undefined && this.sessionPageCache?.key === pageCacheKey) {
      return this.sessionPageCache.response;
    }
    const streaming = new Map<string, AssistantStreamingMessageView>();
    const streamingEvents = this.options.eventRepository?.streamingEvents?.(this.assistantSessionId) ?? [];
    if (streamingEvents.length > 0) {
      const completed = new Set(messages.map((message) => message.runtimeMessageId));
      for (const event of streamingEvents) {
        if (event.type !== 'assistant.message.delta' || event.data.runtimeSessionId !== binding.runtimeSessionId ||
            completed.has(event.data.messageId)) continue;
        const id = event.data.messageId;
        const previous = streaming.get(id);
        streaming.set(id, {
          runtimeSessionId: binding.runtimeSessionId, messageId: id,
          text: (previous?.text ?? '') + event.data.delta,
          createdAt: previous?.createdAt ?? event.occurredAt,
          commandId: previous?.commandId ?? event.commandId,
        });
      }
    }
    const end = query.before === undefined
      ? messages.length
      : messages.findIndex((message) => message.runtimeEntryId === query.before);
    if (end < 0) {
      throw new AssistantSessionServiceError('INVALID_CURSOR', '分页游标无效或不属于当前分支。');
    }
    const limit = query.limit ?? ASSISTANT_SESSION_DEFAULT_LIMIT;
    const start = Math.max(0, end - limit);
    // 文件来源只投影本页消息：逐条读取来源记录，不能随整条历史增长。
    const slice = messages.slice(start, end);
    const page = slice.length === 0 ? [] : await Promise.all(slice.map(message => this.options.fileSources?.project(this.assistantSessionId, message) ?? message).map(message => this.options.images?.projectMessage(this.assistantSessionId, message, () => this.options.adapter.readImageContents(this.assistantSessionId, message.runtimeEntryId)) ?? message));
    for (const message of page) if (message.attachments && this.options.attachments) message.attachments = this.options.attachments.projectMessageAttachments(this.assistantSessionId, message.attachments);
    // 工具执行记录由已落库的事件投影派生；快照只带摘要，与正文同一事件循环窗口读取。
    const toolExecutions = (this.options.eventRepository?.toolExecutionProjections?.(
      this.assistantSessionId,
      ASSISTANT_TOOL_SNAPSHOT_MAX_ITEMS,
    ) ?? []).map(toolExecutionView);
    // 命令锚点让前端把工具记录放回所属 Turn，不必比较跨进程时钟。
    const commandAnchors: AssistantCommandAnchor[] =
      this.options.commandRepository?.listCommandAnchors(this.assistantSessionId) ?? [];
    const pageEntryIds = new Set(page.map((message) => message.runtimeEntryId));
    const runTraces = this.options.eventRepository?.runTraceProjections?.(
      this.assistantSessionId,
      ASSISTANT_TOOL_SNAPSHOT_MAX_ITEMS,
      commandAnchors.filter((anchor) => pageEntryIds.has(anchor.runtimeEntryId)).map((anchor) => anchor.commandId),
    ) ?? [];

    const response: AssistantSessionPageResponse = {
      assistantSessionId: this.assistantSessionId,
      runtimeSessionId: binding.runtimeSessionId,
      messages: page,
      hasMore: start > 0,
      nextBefore: start > 0 ? page[0]?.runtimeEntryId ?? null : null,
      cursor: `${binding.runtimeSessionId}:${snapshot.value.leafEntryId ?? 'empty'}`,
      eventCursor,
      streamingMessages: [...streaming.values()].filter((message) => message.text.length > 0),
      toolExecutions,
      runTraces,
      commandAnchors,
    };
    if (pageCacheKey !== undefined && eventRepoWithVersion?.readVersion?.(this.assistantSessionId) === dbVersion) {
      this.sessionPageCache = { key: pageCacheKey, response };
    }
    return response;
  }

  /** 按 cursor 向前分页读取工具执行摘要。 */
  async listToolExecutions(
    query: AssistantToolExecutionQuery = {},
  ): Promise<AssistantToolExecutionListResponse> {
    await this.initializeForRead();
    if (query.before !== undefined) {
      const before = Number(query.before);
      if (!Number.isSafeInteger(before) || before < 0) {
        throw new AssistantSessionServiceError('INVALID_CURSOR', '工具执行分页游标无效。');
      }
    }
    const limit = query.limit ?? ASSISTANT_TOOL_LIST_DEFAULT_LIMIT;
    const projections = this.options.eventRepository?.toolExecutionProjections?.(
      this.assistantSessionId,
      limit + 1,
      query.before,
    ) ?? [];
    const hasMore = projections.length > limit;
    // 查询结果为升序，溢出探测项位于最前面；丢弃它才能保留最新的 limit 条。
    const page = hasMore ? projections.slice(1) : projections;
    return {
      assistantSessionId: this.assistantSessionId,
      tools: page.map(toolExecutionView),
      hasMore,
      nextBefore: hasMore ? page[0]?.cursor ?? null : null,
      latestCursor: this.options.eventRepository?.latestCursor() ?? '0',
    };
  }

  async getToolExecution(toolCallId: string): Promise<AssistantToolExecutionDetail> {
    await this.initializeForRead();
    const projection = this.options.eventRepository?.toolExecutionProjection?.(
      this.assistantSessionId,
      toolCallId,
    );
    if (!projection) {
      throw new AssistantSessionServiceError('NOT_FOUND', '未找到该工具执行记录。');
    }
    return toolExecutionDetail(projection);
  }

  async getPageState(): Promise<AssistantPageState> {
    await this.initializeForRead();
    return this.options.pageStateRepository.get(this.assistantSessionId);
  }

  async putPageState(input: AssistantPageStatePut): Promise<AssistantPageState> {
    await this.initialize();
    if (input.dailyItems && !this.options.allowDailyDraft?.()) {
      throw new AssistantSessionServiceError('INVALID_REQUEST', '当前会话不接受日常事项草稿。');
    }
    // 旧客户端不带 quote 字段；缺省一律按空引用保存，不保留上一次的残留引用。
    const state: AssistantPageState = { ...input, quote: input.quote ?? null };
    try {
      return this.options.pageStateRepository.save(this.assistantSessionId, state);
    } catch (error) {
      if (error instanceof AssistantPageStateRevisionConflictError) {
        throw new AssistantSessionServiceError(
          'PAGE_STATE_CONFLICT',
          '页面状态已在其他位置更新，请重新读取后再保存。',
        );
      }
      throw error;
    }
  }

  private async initializeOnce(): Promise<CoordinatorSessionBinding> {
    const workingDirectory = this.workingDirectory();
    const cwd = workingDirectory.path;
    const savedBinding = this.options.bindingRepository.get(this.assistantSessionId);
    const existing = this.persistedBinding(savedBinding);
    if (existing) {
      const config = this.configForBinding(existing, cwd);
      const restored = await this.options.adapter.continueSession({
        binding: existing,
        config: this.selectionConfig(existing, config, cwd),
        workingDirectory,
        ...(this.options.sessionDir ? { sessionDir: this.options.sessionDir } : {}),
        ...this.internalTools(),
      });
      if (!restored.ok) {
        throw new AssistantSessionServiceError(
          restored.error.code === 'SESSION_BINDING_MISMATCH'
            ? 'ASSISTANT_SESSION_BINDING_MISMATCH'
            : 'ASSISTANT_SESSION_RECOVERY_FAILED',
          restored.error.code === 'SESSION_BINDING_MISMATCH'
            ? '已保存的 Multivac 绑定与 Pi 会话不一致。'
            : '已保存的 Multivac 会话无法恢复。',
        );
      }
      let confirmed: CoordinatorSessionBinding;
      try {
        confirmed = savedBinding ?? this.options.bindingRepository.insertIfAbsent(
          this.bindingForModel(existing, restored.value.modelConfig),
        ).binding;
      } catch {
        this.options.adapter.disposeSession(this.assistantSessionId);
        throw new AssistantSessionServiceError('ASSISTANT_SESSION_RECOVERY_FAILED', 'binding 恢复保存失败，Pi 选择引用已保留，禁止发布成功状态。');
      }
      if (confirmed.runtimeSessionId !== existing.runtimeSessionId || confirmed.runtimeSessionRef !== existing.runtimeSessionRef) {
        this.options.adapter.disposeSession(this.assistantSessionId);
        throw new AssistantSessionServiceError('ASSISTANT_SESSION_BINDING_MISMATCH', '恢复中的模型选择与并发写入的 binding 不一致。');
      }
      this.seedSelection(confirmed, restored.value.modelConfig);
      return confirmed;
    }

    const initialized = this.options.kind === 'work'
      ? await this.createWorkSession(workingDirectory)
      : await this.options.adapter.continueRecentSession({
      assistantSessionId: this.assistantSessionId,
      config: this.options.runtimeConfig,
      workingDirectory,
      ...this.internalTools(),
      ...(this.options.resolveNewSessionRuntimeConfig
        ? { resolveNewSessionConfig: this.options.resolveNewSessionRuntimeConfig }
        : {}),
      ...(this.options.modelSelectionRecoveryRepository
        ? {
            resolveRecoveredSessionConfig: async (identity) => {
              const selection = this.options.selectionRepository?.getSelection(this.assistantSessionId);
              if (selection) return this.selectionConfig({ ...identity, assistantSessionId: this.assistantSessionId, updatedAt: this.now() }, this.options.runtimeConfig, cwd);
              let record;
              try {
                record = await this.options.modelSelectionRecoveryRepository!.get(
                  identity.runtimeSessionId,
                );
              } catch {
                return null;
              }
              if (!record) return null;
              if (
                record.assistantSessionId !== this.assistantSessionId ||
                record.runtimeSessionRef !== identity.runtimeSessionRef
              ) {
                return null;
              }
              return {
                ...this.options.runtimeConfig,
                model: {
                  thinkingLevel: this.options.runtimeConfig.model.thinkingLevel,
                  source: record.selectionKind,
                  provider: record.provider,
                  modelId: record.modelId,
                  ...(record.profileId ? { profileId: record.profileId } : {}),
                  ...(record.protocol ? { protocol: record.protocol } : {}),
                  ...(record.protocol ? { endpoint: record.endpoint } : {}),
                  ...(record.endpointMode ? { endpointMode: record.endpointMode } : {}),
                  ...(record.resolvedEndpoint !== undefined
                    ? { resolvedEndpoint: record.resolvedEndpoint }
                    : {}),
                },
              };
            },
            persistModelSelectionRecovery: async (recovery) => {
              // 切换后的账本覆盖初始化快照；不得用 saveIfAbsent 重写旧初始化意图。
              if (this.options.selectionRepository?.getSelection(this.assistantSessionId)) return;
              await this.options.modelSelectionRecoveryRepository!.saveIfAbsent({
                version: 1,
                phase: 'initialization-intent',
                selectionKind: recovery.model.source ?? 'base',
                assistantSessionId: this.assistantSessionId,
                runtimeSessionId: recovery.runtimeSessionId,
                runtimeSessionRef: recovery.runtimeSessionRef,
                provider: recovery.model.provider,
                modelId: recovery.model.modelId,
                profileId: recovery.model.profileId ?? null,
                protocol: recovery.model.protocol ?? null,
                endpoint: recovery.model.endpoint ?? null,
                ...(recovery.model.endpointMode ? { endpointMode: recovery.model.endpointMode } : {}),
                resolvedEndpoint: recovery.model.resolvedEndpoint ?? null,
                createdAt: this.now(),
              });
            },
          }
        : {}),
    });
    if (!initialized.ok) {
      if (this.options.creationPurpose === 'reset-preparation' && initialized.error.code === 'RUNTIME_OPERATION_FAILED') {
        throw new AssistantSessionServiceError('ASSISTANT_SESSION_UNAVAILABLE', '重置时无法初始化新会话，原会话已保留，请稍后重试。');
      }
      if (this.options.initialModel) {
        const model = this.options.initialModel;
        throw new AssistantSessionServiceError('ASSISTANT_SESSION_UNAVAILABLE',
          `继承的父会话模型 ${model.provider}/${model.modelId} 初始化失败（${initialized.error.code}），请核对模型配置、认证及推理等级后重试；不会自动切换全局默认模型。`);
      }
      if (initialized.error.code === 'DEFAULT_MODEL_UNAVAILABLE') {
        throw new AssistantSessionServiceError(
          'DEFAULT_MODEL_UNAVAILABLE',
          '全局默认模型当前无法使用；请修复模型配置或认证后重试，不会自动切换模型。',
        );
      }
      if (initialized.error.code === 'MODEL_SELECTION_RECOVERY_REQUIRED') {
        throw new AssistantSessionServiceError(
          'ASSISTANT_SESSION_RECOVERY_FAILED',
          '发现未绑定的 Pi session，但缺少可验证的模型选择恢复记录。',
        );
      }
      if (initialized.error.code === 'MODEL_AUTH_UNAVAILABLE' || initialized.error.code === 'MODEL_NOT_FOUND') {
        const reason = initialized.error.code === 'MODEL_AUTH_UNAVAILABLE' ? '当前模型缺少可用认证。' : '找不到当前会话的模型。';
        throw new AssistantSessionServiceError(
          'ASSISTANT_SESSION_UNAVAILABLE',
          reason + '请到「模型」检查配置和认证。要让新会话使用已添加的模型，请点击「设为默认」后重试。',
        );
      }
      throw new AssistantSessionServiceError(
        'ASSISTANT_SESSION_UNAVAILABLE',
        'Multivac 会话初始化失败。',
      );
    }

    const selectedModel = initialized.value.modelConfig;
    const inherited = this.options.initialModel;
    if (inherited) {
      // modelConfig 是初始化意图；等级可能被 Pi 归一化，必须读取实际模型及其落盘证明。
      const actual = this.options.adapter.readModelSelection(this.assistantSessionId);
      if (!actual.ok || !actual.value.durable || actual.value.runtimeSessionId !== initialized.value.binding.runtimeSessionId ||
        actual.value.runtimeSessionRef !== initialized.value.binding.runtimeSessionRef ||
        !sameSessionModelConfig(inherited, actual.value.model) || inherited.thinkingLevel !== actual.value.model.thinkingLevel ||
        !actual.value.availableThinkingLevels.includes(inherited.thinkingLevel)) {
        const state = actual.ok ? actual.value.model : initialized.value.model;
        this.options.adapter.disposeSession(this.assistantSessionId);
        throw new AssistantSessionServiceError('ASSISTANT_SESSION_UNAVAILABLE',
          `继承的父会话模型或推理等级不兼容或无法持久化对账：请求 ${inherited.provider}/${inherited.modelId}（${inherited.thinkingLevel}），Pi 返回 ${state.provider}/${state.modelId}（${state.thinkingLevel}）。请修复配置后重试，不会静默替换继承设置。`);
      }
    }
    const candidateBinding = this.bindingForModel(initialized.value.binding, selectedModel);
    let result: ReturnType<AssistantSessionBindingRepository['insertIfAbsent']>;
    try {
      result = this.options.bindingRepository.insertIfAbsent(candidateBinding);
    } catch (error) {
      this.options.adapter.disposeSession(this.assistantSessionId);
      throw error;
    }
    if (result.inserted || (
      result.binding.runtimeSessionId === candidateBinding.runtimeSessionId &&
      result.binding.runtimeSessionRef === candidateBinding.runtimeSessionRef
    )) {
      this.seedSelection(result.binding, selectedModel, !initialized.value.resumedExistingSession);
      return result.binding;
    }

    this.options.adapter.disposeSession(this.assistantSessionId);
    const winner = await this.options.adapter.continueSession({
      binding: result.binding,
      config: this.selectionConfig(result.binding, this.configForBinding(result.binding, cwd), cwd),
      workingDirectory,
      ...(this.options.sessionDir ? { sessionDir: this.options.sessionDir } : {}),
      ...this.internalTools(),
    });
    if (!winner.ok) {
      throw new AssistantSessionServiceError(
        winner.error.code === 'SESSION_BINDING_MISMATCH'
          ? 'ASSISTANT_SESSION_BINDING_MISMATCH'
          : 'ASSISTANT_SESSION_RECOVERY_FAILED',
        '并发初始化产生的 Multivac 绑定无法恢复。',
      );
    }
    this.seedSelection(result.binding, winner.value.modelConfig);
    return result.binding;
  }

  private internalTools(): { internalTools?: CoordinatorInternalTools } {
    return this.options.internalTools ? { internalTools: this.options.internalTools } : {};
  }

  /** 只读查询前优先初始化运行时；工作目录不可用且会话已有持久化绑定时降级为只读，不阻断历史展示。 */
  private async initializeForRead(): Promise<{ binding: CoordinatorSessionBinding; live: boolean; cwd?: string }> {
    if (this.options.archived) {
      const binding = this.persistedBinding();
      if (!binding) throw new AssistantSessionServiceError('ASSISTANT_SESSION_UNAVAILABLE', '没有可读取的归档绑定。');
      return { binding, live: false, cwd: this.options.resolveWorkingDirectory().path };
    }
    try {
      return { binding: await this.initialize(), live: true };
    } catch (error) {
      if (!(error instanceof AssistantSessionServiceError) || !error.workingDirectoryUnavailable) throw error;
      const binding = this.persistedBinding();
      if (!binding) throw error;
      return { binding, live: false, ...(error.workingDirectoryPath ? { cwd: error.workingDirectoryPath } : {}) };
    }
  }

  /** 读取已有持久化绑定；binding 丢失但选择账本仍在时沿用账本中的已知身份。 */
  private persistedBinding(
    savedBinding = this.options.bindingRepository.get(this.assistantSessionId),
  ): CoordinatorSessionBinding | undefined {
    if (savedBinding) return savedBinding;
    const selection = this.options.selectionRepository?.getSelection(this.assistantSessionId);
    return selection ? {
      assistantSessionId: this.assistantSessionId,
      harness: this.options.adapter.harness,
      runtimeSessionId: selection.runtimeSessionId,
      runtimeSessionRef: selection.runtimeSessionRef,
      updatedAt: this.now(),
    } : undefined;
  }

  /** 会话工作目录不可用（记录缺失、目录无法创建等）时，会话不启动运行时。 */
  private workingDirectory(): WorkingDirectory {
    try {
      return this.options.resolveWorkingDirectory();
    } catch (error) {
      if (error instanceof WorkingDirectoryUnavailableError) {
        throw new AssistantSessionServiceError('ASSISTANT_SESSION_UNAVAILABLE', error.message, {
          workingDirectoryUnavailable: true,
          workingDirectoryPath: error.path,
        });
      }
      throw new AssistantSessionServiceError('ASSISTANT_SESSION_UNAVAILABLE', '会话工作目录当前不可用。', {
        workingDirectoryUnavailable: true,
      });
    }
  }

  /** 工作会话总是新建 Pi session；子会话使用创建快照，普通顶层会话使用既有默认规则。 */
  private async createWorkSession(workingDirectory: WorkingDirectory) {
    const config = this.options.resolveNewSessionRuntimeConfig
      ? await this.options.resolveNewSessionRuntimeConfig()
      : this.options.runtimeConfig;
    return this.options.adapter.createSession({
      ...(this.options.creationPurpose ? { purpose: this.options.creationPurpose } : {}),
      assistantSessionId: this.assistantSessionId,
      config,
      workingDirectory,
      ...(this.options.sessionDir ? { sessionDir: this.options.sessionDir } : {}),
      ...this.internalTools(),
    });
  }

  private bindingForModel(binding: CoordinatorSessionBinding, selectedModel: CoordinatorRuntimeConfig['model']): CoordinatorSessionBinding {
    return {
      ...binding,
      modelProvider: selectedModel.provider,
      modelId: selectedModel.modelId,
      modelSource: selectedModel.source ?? 'base',
      ...(selectedModel.protocol
        ? { modelProtocol: selectedModel.protocol }
        : {}),
      ...(selectedModel.endpoint !== undefined
        ? { modelEndpoint: selectedModel.endpoint }
        : {}),
      ...(selectedModel.endpointMode ? { modelEndpointMode: selectedModel.endpointMode } : {}),
      ...(selectedModel.resolvedEndpoint !== undefined
        ? { modelResolvedEndpoint: selectedModel.resolvedEndpoint }
        : {}),
      ...(selectedModel.profileId
        ? { modelProfileId: selectedModel.profileId }
        : {}),
    };
  }

  private configForBinding(binding: CoordinatorSessionBinding, cwd: string): CoordinatorRuntimeConfig {
    const hasSelection = this.options.selectionRepository?.getSelection(this.assistantSessionId);
    const persisted = hasSelection ? null : this.options.adapter.readPersistedModelSelection(binding, cwd);
    if (persisted && !persisted.ok) {
      throw new AssistantSessionServiceError('ASSISTANT_SESSION_RECOVERY_FAILED', 'Pi 历史模型无法核对，禁止用当前配置替代。');
    }
    if (!binding.modelProvider || !binding.modelId) {
      // 旧版绑定没有受控引用；保留 Pi 历史的基础模型与等级，不套环境中的新模型。
      return persisted?.ok && persisted.value ? {
        ...this.options.runtimeConfig,
        model: { source: 'base', ...persisted.value },
      } : this.options.runtimeConfig;
    }
    if (persisted?.ok && persisted.value && (persisted.value.provider !== binding.modelProvider || persisted.value.modelId !== binding.modelId)) {
      throw new AssistantSessionServiceError('ASSISTANT_SESSION_RECOVERY_FAILED', '既有 binding 与 Pi 历史模型不一致，禁止回退到初始化模型。');
    }
    return {
      ...this.options.runtimeConfig,
      model: {
        thinkingLevel: this.options.runtimeConfig.model.thinkingLevel,
        source: binding.modelSource ?? 'base',
        provider: binding.modelProvider,
        modelId: binding.modelId,
        ...(binding.modelProtocol ? { protocol: binding.modelProtocol } : {}),
        ...(binding.modelEndpoint !== undefined ? { endpoint: binding.modelEndpoint } : {}),
        ...(binding.modelEndpointMode ? { endpointMode: binding.modelEndpointMode } : {}),
        ...(binding.modelResolvedEndpoint !== undefined
          ? { resolvedEndpoint: binding.modelResolvedEndpoint }
          : {}),
        ...(binding.modelProfileId ? { profileId: binding.modelProfileId } : {}),
      },
    };
  }

  private selectionConfig(binding: CoordinatorSessionBinding, fallback: CoordinatorRuntimeConfig, cwd: string): CoordinatorRuntimeConfig {
    const record = this.options.selectionRepository?.getSelection(this.assistantSessionId);
    if (!record) return fallback;
    if (record.sessionId !== this.assistantSessionId || record.runtimeSessionId !== binding.runtimeSessionId || record.runtimeSessionRef !== binding.runtimeSessionRef) {
      throw new AssistantSessionServiceError('ASSISTANT_SESSION_RECOVERY_FAILED', '模型选择账本与 Pi session 身份不一致。');
    }
    const actual = this.options.adapter.readPersistedModelSelection(binding, cwd);
    if (!actual.ok) throw new AssistantSessionServiceError('ASSISTANT_SESSION_RECOVERY_FAILED', 'Pi 模型历史无法对账。');
    if (!actual.value) throw new AssistantSessionServiceError('ASSISTANT_SESSION_RECOVERY_FAILED', '已建立选择账本的 Pi session 缺少模型历史，禁止重写历史或套用默认。');
    let model = record.model;
    if (record.pending) {
      const candidates = [record.pending.previous, record.pending.target].filter((candidate) =>
        candidate.provider === actual.value?.provider && candidate.modelId === actual.value?.modelId);
      // Pi transcript 不保存端点；同 provider/id 的不同快照无法消除崩溃歧义。
      if (candidates.length === 0 || (candidates.length === 2 &&
        !sameSessionModelConfig(candidates[0]!, candidates[1]!))) {
        throw new AssistantSessionServiceError('ASSISTANT_SESSION_RECOVERY_FAILED', '中断的模型切换无法安全核对真实配置，禁止自动重发或回退。');
      }
      model = candidates[0]!;
    } else if (actual.value && (model.provider !== actual.value.provider || model.modelId !== actual.value.modelId)) {
      throw new AssistantSessionServiceError('ASSISTANT_SESSION_RECOVERY_FAILED', 'Pi 模型历史与已确认选择不一致。');
    }
    return { ...fallback, model: { ...model, thinkingLevel: actual.value?.thinkingLevel ?? model.thinkingLevel } };
  }

  private seedSelection(binding: CoordinatorSessionBinding, model: CoordinatorRuntimeConfig['model'], created = false): void {
    const repository = this.options.selectionRepository;
    if (!repository || repository.getSelection(this.assistantSessionId)) return;
    const actual = this.options.adapter.readModelSelection(this.assistantSessionId);
    const selection: StoredSessionSelection = {
      sessionId: this.assistantSessionId, runtimeSessionId: binding.runtimeSessionId, runtimeSessionRef: binding.runtimeSessionRef,
      revision: 0, model: actual.ok ? actual.value.model : model, pending: null,
      ...(this.options.initialModel ? { thinkingOverride: true } : created ? { thinkingOverride: false } : {}),
      recoveryError: actual.ok && actual.value.durable ? null : 'Pi 模型选择尚未可靠持久化。',
    };
    repository.saveSelection(selection);
  }
}
