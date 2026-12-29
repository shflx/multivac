import { SessionContextManagementService } from './session-context-management-service.js';
import type { ContextCompactionRepository } from '../modules/sessions/context-compaction.js';
import type { ImageService } from './image-service.js';
import type { DailyImageService } from '../modules/daily/daily-images.js';
import type {
  CoordinatorModelConfig, CoordinatorRuntimeConfig, CoordinatorSkill, WorkingDirectory,
} from '@multivac/contracts';
import type {
  CoordinatorAdapter,
  CoordinatorTurnPreparation,
  CoordinatorInternalTools,
  CoordinatorServerNotice,
} from '../modules/sessions/coordinator-adapter.js';
import type {
  AssistantPageStateRepository,
  AssistantSessionBindingRepository,
} from '../modules/sessions/assistant-session.js';
import type { AssistantCommandRepository, AssistantEventRepository } from '../modules/sessions/assistant-turn.js';
import type { ModelSelectionRecoveryRepository } from '../modules/sessions/model-selection-recovery.js';
import type { SessionSelectionRepository } from '../modules/sessions/session-model-selection.js';
import { AssistantEventProjector } from './assistant-event-projector.js';
import type { AssistantEventStream } from './assistant-event-stream.js';
import { AssistantOperationLock } from './assistant-operation-lock.js';
import { AssistantSessionService, AssistantSessionServiceError, type AssistantSessionServiceOptions } from './assistant-session-service.js';
import { AssistantTurnCommandService, type AssistantTurnCommandServiceOptions, type QuoteSourceSession } from './assistant-turn-command-service.js';
import type { ModelAccessService } from './model-access-service.js';
import type { ModelSettingsService } from './model-settings-service.js';
import { SessionModelSelectionService } from './session-model-selection-service.js';
import type { SessionRuntime } from './session-runtimes.js';
import type { MessageFileSources } from './message-file-sources.js';
import type { AssistantAgentExecution } from '../modules/sessions/assistant-turn.js';
import { sameSessionModelConfig } from '../modules/sessions/session-model-selection.js';

/** 所有会话共享的依赖：同一个 Pi 适配器、SQLite 仓储、公共事件流与模型配置。 */
export interface AssistantSessionRuntimeDependencies {
  canSendMessageFiles?(sessionId: string): boolean;
  contextCompactions?: ContextCompactionRepository;
  stopExecution?: (sessionId: string, executionId: string) => Promise<void>;
  images?: ImageService;
  dailyImages?: DailyImageService;
  attachments?: Pick<import('./task-attachment-service.js').TaskAttachmentService, 'messageDraft' | 'sendMessageDraft' | 'projectMessageAttachments'>;
  onModelSelectionChanged?: (sessionId: string) => void;
  adapter: CoordinatorAdapter;
  bindingRepository: AssistantSessionBindingRepository;
  pageStateRepository: AssistantPageStateRepository;
  commandRepository: AssistantCommandRepository;
  eventRepository: AssistantEventRepository;
  selectionRepository: SessionSelectionRepository;
  eventStream: AssistantEventStream;
  modelSettingsService: ModelSettingsService;
  modelAccessService?: ModelAccessService;
  fileSources?: MessageFileSources;
}

export interface AssistantSessionRuntimeOptions {
  workBudget?: import('./work-turn-budget.js').WorkTurnBudgetPorts;
  beforeModelMutation?: () => void;
  allowDailyDraft?: AssistantSessionServiceOptions['allowDailyDraft'];
  canReadContent?: () => boolean;
  supportsContextManagement?: () => boolean;
  prepareText?: (text: string, commandId: string) => { text: string; skill?: CoordinatorSkill };
  resolveBookQuote?: (quote: import('@multivac/contracts').AssistantBookQuote) => Promise<import('@multivac/contracts').CoordinatorBookQuote>;
  authorizeSend?: (command: import('@multivac/contracts').SendAssistantMessageCommand) => void;
  beforeSend?: () => void;
  onPromptAnchored?: AssistantTurnCommandServiceOptions['onPromptAnchored'];
  onPromptStarted?: AssistantTurnCommandServiceOptions['onPromptStarted'];
  resolveAgentExecution?: (agentId: string) => Promise<AssistantAgentExecution>;
  sessionId: string;
  kind: 'coordinator' | 'work';
  runtimeConfig: CoordinatorRuntimeConfig;
  initialModel?: CoordinatorModelConfig;
  resolveNewSessionRuntimeConfig: () => Promise<CoordinatorRuntimeConfig>;
  /** 从会话记录读取工作目录（类型 + 路径）并确保其存在；每次创建或恢复 Pi 会话前调用。 */
  resolveWorkingDirectory: () => WorkingDirectory;
  sessionDir?: string;
  modelSelectionRecoveryRepository?: ModelSelectionRecoveryRepository;
  /** 解析发送时附带的上下文引用；未提供时该会话不接受上下文引用。 */
  resolveContext?: AssistantTurnCommandServiceOptions['resolveContext'];
  /** 读取跨会话引用的来源会话；未提供时该会话只接受同会话引用。 */
  resolveQuoteSource?: (sessionId: string) => Promise<QuoteSourceSession>;
  resolveMcpQuote?: (quote: import('@multivac/contracts').AssistantMcpQuote) => import('@multivac/contracts').CoordinatorMcpQuote;
  assertMcpQuoteForDispatch?: (quote: import('@multivac/contracts').AssistantMcpQuote, commandId: string) => void;
  resolveFileQuote?: (quote: import('@multivac/contracts').AssistantFileQuote) => Promise<import('@multivac/contracts').CoordinatorFileQuote>;
  /** 会话首轮附带的上下文（栈式深入承接父会话背景）。 */
  resolveInitialContext?: AssistantTurnCommandServiceOptions['resolveInitialContext'];
  /** 服务端内部工具：按会话种类传入实际开放的集合。 */
  internalTools?: CoordinatorInternalTools;
  /** 新一轮派发前读取全局关联项目，用于任务与委派的默认项目。 */
  readAssociatedProject?: AssistantTurnCommandServiceOptions['readAssociatedProject'];
  /** 待告诉模型的服务端通知（提议的处理结果）：只给全局 Multivac，在它开始新的一轮时随发送写入。 */
  takeServerNotice?: () => CoordinatorServerNotice | undefined;
}

/**
 * 单个会话的完整运行时：页面与历史读取、命令受理与对账、选模、Pi 事件投影。
 *
 * 每个会话持有自己的操作互斥区：发送 handoff 与选模只在同一会话内互斥，
 * 不同会话可以同时运行，一个会话的取消、失败或恢复不影响其他会话。
 */
export class AssistantSessionRuntime implements SessionRuntime {
  readonly sessionId: string;
  readonly session: AssistantSessionService;
  readonly commands: AssistantTurnCommandService;
  readonly selection: SessionModelSelectionService;
  readonly context: SessionContextManagementService | undefined;
  private readonly projector: AssistantEventProjector;
  private readonly lock = new AssistantOperationLock();
  private readonly unsubscribeModelSettings: () => void;
  private disposed = false;
  private toolsChanged = false;

  constructor(
    private readonly dependencies: AssistantSessionRuntimeDependencies,
    options: AssistantSessionRuntimeOptions,
  ) {
    this.sessionId = options.sessionId;
    const lock = this.lock;
    this.session = new AssistantSessionService({
      ...(dependencies.images ? { images: dependencies.images } : {}),
      ...(dependencies.attachments ? { attachments: dependencies.attachments } : {}),
      adapter: dependencies.adapter,
      bindingRepository: dependencies.bindingRepository,
      pageStateRepository: dependencies.pageStateRepository,
      eventRepository: dependencies.eventRepository,
      // 工具执行记录按命令锚点回填到所属 Turn，分页读取需要同一份回执视图。
      commandRepository: dependencies.commandRepository,
      runtimeConfig: options.runtimeConfig,
      ...(options.initialModel ? { initialModel: options.initialModel } : {}),
      resolveWorkingDirectory: options.resolveWorkingDirectory,
      selectionRepository: dependencies.selectionRepository,
      assistantSessionId: options.sessionId,
      kind: options.kind,
      ...(options.allowDailyDraft ? { allowDailyDraft: options.allowDailyDraft } : {}),
      ...(dependencies.fileSources ? { fileSources: dependencies.fileSources } : {}),
      ...(options.sessionDir ? { sessionDir: options.sessionDir } : {}),
      ...(options.internalTools ? { internalTools: options.internalTools } : {}),
      ...(options.modelSelectionRecoveryRepository
        ? { modelSelectionRecoveryRepository: options.modelSelectionRecoveryRepository }
        : {}),
      resolveNewSessionRuntimeConfig: options.resolveNewSessionRuntimeConfig,
      // 首次成功初始化后才能中断上一进程遗留的回执并接入 Pi 事件；恢复按会话进行。
      onInitialized: () => {
        this.session.seedFileSources();
        this.commands.reconcileStartupReceipts();
        this.projector.start();
        this.refreshIdleModelProfile();
      },
    });
    this.context = dependencies.contextCompactions ? new SessionContextManagementService({
      sessionId: options.sessionId, adapter: dependencies.adapter, repository: dependencies.contextCompactions,
      bindings: dependencies.bindingRepository, lock, supported: options.supportsContextManagement ?? (() => options.kind === 'coordinator'),
      isRunning: () => this.commands.isRunning(), onChanged: () => { dependencies.onModelSelectionChanged?.(options.sessionId); this.refreshIdleModelProfile(); },
    }) : undefined;
    this.commands = new AssistantTurnCommandService({
      ...(options.resolveBookQuote ? { resolveBookQuote: options.resolveBookQuote } : {}),
      ...(dependencies.images ? { images: dependencies.images } : {}),
      ...(dependencies.attachments ? { attachments: dependencies.attachments } : {}),
      ...(dependencies.canSendMessageFiles ? { canSendMessageFiles: dependencies.canSendMessageFiles } : {}),
      authorizeSend: (command) => {
        if (this.disposed) throw new AssistantSessionServiceError('COMMAND_STATE_MISMATCH', '此会话运行时已释放，请重新打开会话。');
        this.context?.settleRecoveredOperation();
        if (this.context?.blocksExecution()) throw new AssistantSessionServiceError('COMMAND_STATE_MISMATCH', '上下文压缩正在执行或待核对，暂不能发送。');
        options.authorizeSend?.(command);
      },
      ...(options.resolveMcpQuote ? { resolveMcpQuote: options.resolveMcpQuote } : {}),
      ...(options.assertMcpQuoteForDispatch ? { assertMcpQuoteForDispatch: options.assertMcpQuoteForDispatch } : {}),
      ...(options.resolveFileQuote ? { resolveFileQuote: options.resolveFileQuote } : {}),
      ...(dependencies.stopExecution ? { stopExecution: dependencies.stopExecution } : {}),
      sessionService: this.session,
      adapter: dependencies.adapter,
      commandRepository: dependencies.commandRepository,
      eventStream: dependencies.eventStream,
      assistantSessionId: options.sessionId,
      operationLock: lock,
      ...(options.workBudget ? { workBudget: {
        ...options.workBudget,
        publishFailure(commandId, error) {
          const mutation = dependencies.eventRepository.project({
            sourceKey: `command:${commandId}:budget`, assistantSessionId: options.sessionId, commandId,
            type: 'assistant.run.failed', data: { error }, occurredAt: new Date().toISOString(),
          }, { type: 'terminal', commandId, terminalOutcome: 'failed', error });
          dependencies.eventStream.publish(mutation.event);
        },
      } } : {}),
      ...(options.onPromptAnchored ? { onPromptAnchored: options.onPromptAnchored } : {}),
      ...(options.onPromptStarted ? { onPromptStarted: options.onPromptStarted } : {}),
      onRunningChanged: () => { dependencies.onModelSelectionChanged?.(options.sessionId); this.refreshIdleModelProfile(); },
      ...(options.resolveAgentExecution ? {
        resolveAgentExecution: options.resolveAgentExecution,
        withAgentSelectionForSend: async <T,>(execution: AssistantAgentExecution, dispatch: (prepared?: CoordinatorTurnPreparation) => T) => {
          const settings = dependencies.modelSettingsService;
          const appending = this.commands.currentPromptCommandId() !== null;
          const version = settings.readVersion();
          const access = dependencies.modelAccessService;
          const accessVersion = access ? await access.readVersion() : undefined;
          if (execution.model.profileId) {
            const configured = await settings.getModelProfileRuntimeConfig(execution.model.profileId, { applyDefaultThinking: false });
            const target = { ...configured, thinkingLevel: execution.model.thinkingLevel };
            // 原运行的窗口已冻结；仅窗口变化不阻断追加，其他能力与端点仍完整核对。
            const { contextWindow: _currentWindow, ...currentIdentity } = execution.model;
            const { contextWindow: _targetWindow, ...targetIdentity } = target;
            const matches = sameSessionModelConfig(execution.model, target) ||
              (appending && sameSessionModelConfig(currentIdentity, targetIdentity));
            if (!matches) throw new Error('已受理的模型配置已失效，消息未发送。');
          }
          return settings.withReadVersion(version, async () => {
            const handoff = async (assertCurrent: () => void) => {
              // prompt 激活前由 prepareTurnExecution 认证目标；追加复核当前实际目标模型。
              let preparation: CoordinatorTurnPreparation | undefined;
              if (appending) {
                const valid = await dependencies.adapter.validateModelSelection(options.sessionId);
                if (!valid.ok || !valid.value) throw new Error('当前执行者的模型认证或能力已失效，追加消息未发送。');
              } else {
                const prepared = await dependencies.adapter.prepareTurnExecution(options.sessionId, execution.model, execution.instructions);
                if (!prepared?.ok || !sameSessionModelConfig(execution.model, prepared.value.model) || prepared.value.model.thinkingLevel !== execution.model.thinkingLevel) throw new Error('Pi 本轮配置或认证无法核对，消息未发送。');
                preparation = prepared.value;
              }
              settings.assertReadVersion(version);
              assertCurrent();
              options.beforeSend?.();
              return { value: dispatch(preparation) };
            };
            return access && accessVersion ? access.withReadVersion(accessVersion, handoff) : handoff(() => {});
          });
        },
      } : {}),
      validateSelectionForSend: async () => {
        // 发送互斥区内按原绑定重装常驻会话，运行中追加仍沿用本轮工具。
        if (this.toolsChanged && !this.isRunning()) {
          this.toolsChanged = false;
          this.projector.close();
          this.session.invalidateTools();
          await this.session.initialize();
        }
        options.beforeSend?.();
        return this.selection.prepareForSend();
      },
      withSelectionForSend: (dispatch) => this.selection.withSelectionForSend(() => { options.beforeSend?.(); return dispatch(); }),
      ...(options.prepareText ? { prepareText: options.prepareText } : {}),
      ...(options.resolveContext ? { resolveContext: options.resolveContext } : {}),
      ...(dependencies.dailyImages ? { dailyImages: dependencies.dailyImages } : {}),
      ...(options.resolveQuoteSource ? { resolveQuoteSource: options.resolveQuoteSource } : {}),
      ...(options.resolveInitialContext ? { resolveInitialContext: options.resolveInitialContext } : {}),
      ...(options.readAssociatedProject ? { readAssociatedProject: options.readAssociatedProject } : {}),
      ...(options.takeServerNotice ? { takeServerNotice: options.takeServerNotice } : {}),
    });
    this.selection = new SessionModelSelectionService({
      adapter: dependencies.adapter,
      ...(dependencies.stopExecution ? { stopExecution: dependencies.stopExecution } : {}),
      sessionService: this.session,
      repository: dependencies.selectionRepository,
      settings: dependencies.modelSettingsService,
      ...(dependencies.modelAccessService ? { access: dependencies.modelAccessService } : {}),
      lock,
      sessionId: options.sessionId,
      beforeMutation: () => { options.beforeModelMutation?.(); this.context?.settleRecoveredOperation(); },
      isRunning: () => this.commands.isRunning() || Boolean(this.context?.blocksExecution()),
      ...(dependencies.onModelSelectionChanged ? { onChanged: dependencies.onModelSelectionChanged } : {}),
    });
    this.unsubscribeModelSettings = dependencies.modelSettingsService.onConfigurationChanged(() => this.refreshIdleModelProfile());
    this.projector = new AssistantEventProjector({
      adapter: dependencies.adapter,
      eventRepository: dependencies.eventRepository,
      eventStream: dependencies.eventStream,
      assistantSessionId: options.sessionId,
      currentPromptCommandId: () => this.commands.currentPromptCommandId(),
      deferTerminal: commandId => {
        const budget = this.commands.workBudget;
        if (budget?.stopping(commandId)) return true;
        budget?.close(commandId);
        return false;
      },
      onHistoryChanged: () => { if (options.canReadContent?.() !== false) this.session.captureFileSources(); },
    });
  }

  private refreshIdleModelProfile(): void {
    if (this.disposed) return;
    // 后台刷新失败不伪造生效；下一次发送仍须完整准入，未知选模结果只走原账本核对。
    void this.selection.refreshForIdle().catch(() => {});
  }

  initialize(): Promise<unknown> {
    return this.session.initialize();
  }

  invalidateTools(): void {
    this.toolsChanged = true;
  }

  withOperationLock<T>(operation: () => T): Promise<T> {
    return this.lock.run(async () => operation());
  }

  get operationPending(): boolean { return this.lock.occupied; }

  isRunning(): boolean {
    return this.commands.isRunning() || Boolean(this.context?.blocksExecution());
  }

  /**
   * 在本会话的互斥区内执行改变执行环境的最后一个操作（归入项目换工作目录）：
   * 先等排在前面的发送 handoff 与选模完成、进行中的初始化落定，再同步执行 operation。
   * 成功后互斥区关闭，排在后面的发送与选模一律拒绝（没有建立回执，可以重试到新的运行时上）；
   * 调用方在 operation 中释放本运行时。operation 抛错时互斥区照常可用。
   */
  retire<T>(operation: () => T): Promise<T> {
    return this.lock.runFinal(async () => {
      await this.session.settleInitialization();
      this.context?.settleRecoveredOperation();
      return operation();
    }, () => new AssistantSessionServiceError(
      'COMMAND_STATE_MISMATCH',
      '会话刚刚更换了工作目录，这次操作没有执行，请重试。',
    ));
  }

  /** 关闭事件投影并释放该会话的 Pi session；不影响其他会话。 */
  dispose(): void {
    this.disposed = true;
    this.unsubscribeModelSettings();
    this.commands.workBudget?.close();
    this.session.close();
    this.projector.close();
    this.dependencies.adapter.disposeSession(this.sessionId);
  }
}
