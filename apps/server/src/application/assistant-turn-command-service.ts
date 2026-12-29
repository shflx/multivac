import { WorkTurnBudget, type WorkTurnBudgetPorts } from './work-turn-budget.js';
import type { TaskAttachmentService } from './task-attachment-service.js';
import { SkillError } from '../modules/skills/skill-package.js';
import type {
  AssistantCommandReceipt,
  AssistantCommandReconciliationResponse,
  AssistantMessageView,
  AssistantCommandTerminalOutcome,
  AssistantContextRef,
  CancelAssistantTurnCommand,
  CoordinatorParentSessionContext,
  CoordinatorQuote,
  CoordinatorSessionContext,
  CoordinatorSkill,
  CurrentViewSnapshot,
  SendAssistantMessageCommand,
} from '@multivac/contracts';
import {
  ASSISTANT_DRAFT_MAX_UTF8_BYTES,
  assistantExecutionError,
  type AssistantExecutionError,
  GLOBAL_ASSISTANT_SESSION_ID,
  IMAGE_LIMITS,
} from '@multivac/contracts';
import type { AssistantSessionService } from './assistant-session-service.js';
import type { CoordinatorAdapter, CoordinatorImage, CoordinatorServerNotice, CoordinatorTurnPreparation } from '../modules/sessions/coordinator-adapter.js';
import type {
  AssistantCommandRepository,
  AssistantAgentExecution,
  StoredAssistantCommandReceipt,
} from '../modules/sessions/assistant-turn.js';
import { AssistantEventStream } from './assistant-event-stream.js';
import { AssistantOperationLock } from './assistant-operation-lock.js';
import { validateAssistantQuote } from '../modules/sessions/assistant-quote.js';
import { ImageError, type ImageService } from './image-service.js';
import type { DailyImageService } from '../modules/daily/daily-images.js';
import { DailyError } from '../modules/daily/repository.js';
import { jsonSha256Fingerprint } from '../modules/fingerprint.js';

export class AssistantTurnCommandServiceError extends Error {
  constructor(
    readonly code: 'INVALID_REQUEST' | 'ASSISTANT_SESSION_BINDING_MISMATCH' |
      'COMMAND_ID_CONFLICT' | 'COMMAND_STATE_MISMATCH',
    message: string,
    readonly receipt?: AssistantCommandReceipt,
  ) {
    super(message);
    this.name = 'AssistantTurnCommandServiceError';
  }
}

export interface AssistantTurnCommandServiceOptions {
  workBudget?: WorkTurnBudgetPorts & { publishFailure(commandId: string, error: AssistantExecutionError): void };
  stopExecution?: (sessionId: string, executionId: string) => Promise<void>;
  prepareText?: (text: string, commandId: string) => { text: string; skill?: CoordinatorSkill };
  resolveBookQuote?: (quote: import('@multivac/contracts').AssistantBookQuote) => Promise<import('@multivac/contracts').CoordinatorBookQuote>;
  resolveMcpQuote?: (quote: import('@multivac/contracts').AssistantMcpQuote) => import('@multivac/contracts').CoordinatorMcpQuote;
  assertMcpQuoteForDispatch?: (quote: import('@multivac/contracts').AssistantMcpQuote, commandId: string) => void;
  images?: ImageService;
  dailyImages?: DailyImageService;
  attachments?: Pick<TaskAttachmentService, 'messageDraft' | 'sendMessageDraft'>;
  canSendMessageFiles?(sessionId: string): boolean;
  authorizeSend?: (command: SendAssistantMessageCommand) => void;
  /** 仅普通工作会话注入；在会话互斥区内解析并冻结服务端执行配置。 */
  resolveAgentExecution?: (agentId: string) => Promise<AssistantAgentExecution>;
  withAgentSelectionForSend?: <T>(execution: AssistantAgentExecution, dispatch: (prepared?: CoordinatorTurnPreparation) => T) => Promise<{ value: T }>;
  sessionService: AssistantSessionService;
  adapter: CoordinatorAdapter;
  commandRepository: AssistantCommandRepository;
  eventStream: AssistantEventStream;
  assistantSessionId?: string;
  operationLock?: AssistantOperationLock;
  onRunningChanged?: () => void;
  onPromptAnchored?: () => void;
  onPromptStarted?: (commandId: string, text: string, model?: import('@multivac/contracts').CoordinatorModelConfig) => void;
  /** 返回首次模型准入的版本断言，跨异步准备保留到最终 handoff。 */
  validateSelectionForSend?: () => Promise<void | (() => void)>;
  withSelectionForSend?: <T>(dispatch: () => T) => Promise<{ value: T }>;
  /**
   * 把上下文引用解析为交给模型的会话上下文；引用无效时抛出 INVALID_REQUEST。
   * 未提供时本会话不接受上下文引用。
   */
  resolveContext?: (refs: readonly AssistantContextRef[]) => Promise<ResolvedAssistantContext | undefined>;
  /**
   * 读取跨会话引用的来源会话：会话名、Pi session 与可读历史。来源不存在或已归档时抛出
   * INVALID_REQUEST。未提供时本会话只接受同会话引用。
   */
  resolveQuoteSource?: (sessionId: string) => Promise<QuoteSourceSession>;
  resolveFileQuote?: (quote: import('@multivac/contracts').AssistantFileQuote) => Promise<import('@multivac/contracts').CoordinatorFileQuote>;
  /**
   * 会话首轮附带的上下文（栈式深入的子会话承接父会话背景）。只在会话还没有用户消息
   * 时随 prompt 附带一次，之后的发送不再重复。
   */
  resolveInitialContext?: () => CoordinatorParentSessionContext | undefined;
  /** 新一轮派发前读取全局关联；运行期间不可更改，追加消息沿用本轮上下文。 */
  readAssociatedProject?: () => import('@multivac/contracts').CoordinatorAssociatedProject;
  /**
   * 取出本会话待告诉模型的服务端通知（提议的处理结果），取出即记为已告诉。只在开始新的一轮（prompt）时
   * 随发送交给适配器，最先落入会话；steer / followUp 并入进行中的一轮，不携带。未提供时本会话没有服务端通知。
   */
  takeServerNotice?: () => CoordinatorServerNotice | undefined;
}

interface ResolvedAssistantContext {
  context: CoordinatorSessionContext;
  dailyImageIds?: readonly string[];
}

/** 跨会话引用来源会话的快照。 */
export interface QuoteSourceSession {
  sessionId: string;
  title: string;
  runtimeSessionId: string;
  messages: readonly AssistantMessageView[];
}

function publicReceipt(receipt: StoredAssistantCommandReceipt): AssistantCommandReceipt {
  const { payloadFingerprint: _fingerprint, dispatchMode: _dispatchMode, agentExecution: _execution, ...result } = receipt;
  return result;
}

const commandFingerprint = jsonSha256Fingerprint;

function sendFingerprint(command: SendAssistantMessageCommand): string {
  return commandFingerprint({
    kind: 'send',
    commandId: command.commandId,
    assistantSessionId: command.assistantSessionId,
    text: command.text,
    ...(command.attachmentDraftId ? { attachmentDraftId: command.attachmentDraftId } : {}),
    imageIds: command.imageIds ?? [],
    ...(command.agentId ? { agentId: command.agentId } : {}),
    contextRefs: command.contextRefs,
    // 引用是发送内容的一部分；同 commandId 换引用必须判为冲突，不能复用旧回执。
    quote: command.quote ?? null,
    streamingBehavior: command.streamingBehavior ?? null,
  });
}

function cancelFingerprint(command: CancelAssistantTurnCommand): string {
  return commandFingerprint({
    kind: 'cancel',
    commandId: command.commandId,
    assistantSessionId: command.assistantSessionId,
  });
}

/** commandId 幂等只覆盖一次 Pi handoff；崩溃后的不确定窗口通过回执对账暴露。 */
export class AssistantTurnCommandService {
  readonly workBudget?: WorkTurnBudget;
  private readonly assistantSessionId: string;
  private readonly inFlight = new Map<string, {
    kind: 'send' | 'cancel';
    fingerprint: string;
    promise: Promise<AssistantCommandReceipt>;
  }>();
  private readonly dispatchLocks = new Map<string, Promise<void>>();
  private readonly abortDispatches = new Map<string, ReturnType<CoordinatorAdapter['abort']>>();
  private reviewHistory: readonly { commandId: string; at: string; text: string }[] = [];
  private activePromptCommandId: string | null = null;
  // 发起进行中这一轮的窗口（prompt 命令的发送请求携带）；steer / followUp 并入这一轮，不改变它。
  private activePromptWindowId: string | null = null;
  // 发起窗口在发送时的当前视图；同一窗口在这一轮中追加（steer / followUp）的消息带来更新的视图。
  private activePromptView: CurrentViewSnapshot | null = null;
  // 本机 HTTP 来源仅在本轮有效，远程追加会撤销。
  private activePromptLocal = false;
  // 仅由 HTTP 终端入口校验授予；不可信追加一旦交接，本轮保持撤销。
  private activePromptTerminalAccessAllowed = false;
  private readonly startupCommandIds: string[];
  private startupReconciled = false;

  constructor(private readonly options: AssistantTurnCommandServiceOptions) {
    this.assistantSessionId = options.assistantSessionId ?? GLOBAL_ASSISTANT_SESSION_ID;
    if (options.workBudget) this.workBudget = new WorkTurnBudget(options.workBudget, async commandId => {
      if (commandId !== this.activePromptCommandId) return false;
      return (await this.abortPrompt(commandId)).ok;
    });
    this.startupCommandIds = options.commandRepository.listNonTerminal(this.assistantSessionId).map((receipt) => receipt.commandId);
  }

  /**
   * 发送消息。delivery.windowId 是发出这条消息的窗口：只作为这一轮的来源记在内存中（内部工具的改动据此注明
   * 发起窗口），不写入回执、不参与幂等指纹；同一命令的重试以第一次受理时的窗口为准。
   * command.view（发送时窗口的当前视图）同样只作为这一轮的来源记在内存中，不参与指纹、不写入回执。
   */
  send(
    command: SendAssistantMessageCommand,
    delivery: { assertCurrent?: () => void; directUser?: boolean; windowId?: string | null; signal?: AbortSignal; localPrompt?: boolean; terminalAccessAllowed?: boolean } = {},
  ): Promise<AssistantCommandReceipt> {
    const fingerprint = sendFingerprint(command);
    return this.singleFlight(command.commandId, 'send', fingerprint, async () => {
      const existing = this.options.commandRepository.get(command.commandId);
      if (existing) return this.replayOrConflict(existing, 'send', fingerprint);
      this.options.authorizeSend?.(command);
      this.validateSend(command);
      return this.executeSend(command, fingerprint, delivery.windowId ?? null, command.view ?? null,
        { directUser: delivery.directUser === true, localPrompt: delivery.localPrompt === true, terminalAccessAllowed: delivery.terminalAccessAllowed === true }, delivery.signal, delivery.assertCurrent);
    });
  }

  cancel(command: CancelAssistantTurnCommand): Promise<AssistantCommandReceipt> {
    const fingerprint = cancelFingerprint(command);
    return this.singleFlight(
      command.commandId,
      'cancel',
      fingerprint,
      async () => {
        const existing = this.options.commandRepository.get(command.commandId);
        if (existing) return this.replayOrConflict(existing, 'cancel', fingerprint);
        this.validateSession(command.assistantSessionId);
        return this.executeCancel(command, fingerprint);
      },
    );
  }

  get(commandId: string): AssistantCommandReconciliationResponse {
    const stored = this.options.commandRepository.get(commandId);
    // 回执只在所属会话中可见；其他会话按未知返回，不泄露跨会话命令。
    const receipt = stored?.assistantSessionId === this.assistantSessionId ? stored : undefined;
    return receipt
      ? { commandId, status: receipt.status, receipt: publicReceipt(receipt) }
      : { commandId, status: 'unknown', receipt: null };
  }

  currentReviewIntent() {
    return this.reviewHistory;
  }

  private recordUserMessage({ commandId, text }: SendAssistantMessageCommand, at: string) {
    this.reviewHistory = [...this.reviewHistory.slice(-3), { commandId, at, text }];
  }

  currentPromptCommandId(): string | null {
    return this.activePromptCommandId;
  }

  /** 发起进行中这一轮的窗口；不在一轮之中或发送时没有窗口身份时为 null。 */
  currentPromptWindowId(): string | null {
    return this.activePromptCommandId === null ? null : this.activePromptWindowId;
  }

  /** 发起窗口在发送（或在这一轮中追加消息）时的当前视图；不在一轮之中或没有带视图时为 null。 */
  currentPromptView(): CurrentViewSnapshot | null {
    return this.activePromptCommandId === null ? null : this.activePromptView;
  }

  currentPromptIsLocal(): boolean {
    return this.activePromptCommandId !== null && this.activePromptLocal;
  }

  /** 服务端核实的本轮终端来源；视图更新和本机追加不能重新授予。 */
  currentPromptAllowsTerminalAccess(): boolean {
    return this.activePromptCommandId !== null && this.activePromptTerminalAccessAllowed;
  }

  /**
   * 这一轮中发起窗口的界面已被切换（Multivac 的工作区工具导航或改了它正在看的现场）：之后的工具调用以更新后的视图为准。
   * 只作用于仍在进行的这一轮（commandId 相同）；之后同一窗口追加消息时，以追加时带来的快照为准。
   */
  updatePromptView(commandId: string, view: CurrentViewSnapshot): void {
    if (this.activePromptCommandId === commandId) this.activePromptView = view;
  }

  isRunning(): boolean {
    const streaming = this.options.adapter.isBusy(this.assistantSessionId);
    return this.activePromptCommandId !== null || (streaming.ok && streaming.value) ||
      this.options.commandRepository.listNonTerminal(this.assistantSessionId).some((command) => command.kind === 'send');
  }

  async reconcileOnStartup(): Promise<void> {
    await this.options.sessionService.initialize();
    this.reconcileStartupReceipts();
  }

  reconcileStartupReceipts(): void {
    if (this.startupReconciled) return;
    for (const commandId of this.startupCommandIds) {
      const receipt = this.options.commandRepository.get(commandId);
      if (!receipt || receipt.status === 'terminal' || commandId === this.activePromptCommandId) continue;
      this.capturePromptAnchor(commandId);
      const mutation = this.options.commandRepository.reconcile(commandId, 'failed', {
        code: 'COMMAND_INTERRUPTED',
        message: '服务重启前命令尚未终结；provider stream 不可跨进程恢复，已标记为中断。',
      });
      this.options.eventStream.publish(mutation.event);
    }
    this.startupReconciled = true;
  }

  /** 原始历史边界之后的首条用户消息属于本次 prompt；没有边界或边界已离开分支时不猜归属。 */
  private capturePromptAnchor(commandId: string): void {
    const anchor = this.options.commandRepository.getPromptAnchor(commandId);
    if (!anchor || anchor.userRuntimeEntryId) return;
    const receipt = this.options.commandRepository.get(commandId);
    const snapshot = this.options.adapter.readActiveBranch(this.assistantSessionId);
    if (!snapshot.ok || snapshot.value.runtimeSessionId !== receipt?.runtimeSessionId) return;
    const messages = snapshot.value.messages;
    const baseline = anchor.baselineRuntimeEntryId === null ? -1 : messages.findIndex(message => message.runtimeEntryId === anchor.baselineRuntimeEntryId);
    if (anchor.baselineRuntimeEntryId !== null && baseline < 0) return;
    const user = messages.slice(baseline + 1).find(message => message.role === 'user');
    if (user) {
      this.options.commandRepository.anchorPrompt(commandId, user.runtimeEntryId);
      this.options.onPromptAnchored?.();
    }
  }

  private async executeSend(
    command: SendAssistantMessageCommand,
    fingerprint: string,
    windowId: string | null,
    view: CurrentViewSnapshot | null,
    { directUser, localPrompt, terminalAccessAllowed }: { directUser: boolean; localPrompt: boolean; terminalAccessAllowed: boolean },
    signal?: AbortSignal,
    assertCurrent?: () => void,
  ): Promise<AssistantCommandReceipt> {
    const binding = await this.options.sessionService.initialize();
    const existing = this.options.commandRepository.get(command.commandId);
    if (existing) return this.replayOrConflict(existing, 'send', fingerprint);
    // 引用来源与上下文须在受理前核对：拒绝发生在建立回执之前，草稿与引用原样留在页面。
    let quote = await this.validateQuoteSource(command, binding.runtimeSessionId);
    const resolved = command.contextRefs.length ? await this.options.resolveContext!(command.contextRefs) : undefined;
    let context = resolved?.context;
    const dailyImageIds = resolved?.dailyImageIds ?? [];
    const imageCount = (command.imageIds?.length ?? 0) + dailyImageIds.length;
    if (imageCount > IMAGE_LIMITS.count) {
      throw new AssistantTurnCommandServiceError('INVALID_REQUEST', `含事项图片共 ${imageCount} 张，超过每条消息 ${IMAGE_LIMITS.count} 张上限。`);
    }
    const checkImages = (preparation?: CoordinatorTurnPreparation) => {
      if (imageCount && !(this.options.adapter.capabilities.imageInput && (preparation
        ? preparation.supportsImageInput : this.options.adapter.supportsImageInput(command.assistantSessionId)))) {
        throw new AssistantTurnCommandServiceError('INVALID_REQUEST', '当前模型不支持图片输入或能力未确定，请核对模型配置；图片未发送。');
      }
    };

    const requireMessageFiles = () => {
      const allowed = this.options.canSendMessageFiles?.(command.assistantSessionId) ?? (command.assistantSessionId === GLOBAL_ASSISTANT_SESSION_ID);
      if (!allowed || !this.options.attachments) throw new AssistantTurnCommandServiceError('INVALID_REQUEST', '当前会话不能发送文件附件。');
      return this.options.attachments;
    };
    if (command.attachmentDraftId) {
      const attachments = requireMessageFiles().messageDraft(command.assistantSessionId, command.attachmentDraftId, command.commandId);
      context = { ...(context ?? { kind: 'attachments' as const, title: '用户附加的文件' }), attachments };
    }

    let promptBaseline: string | null | undefined;
    let stopAnchorTracking: (() => void) | undefined;
    const runAnchor = (): string | null => {
      if (promptBaseline === undefined) return null;
      try {
        const snapshot = this.options.adapter.readActiveBranch(command.assistantSessionId);
        if (!snapshot.ok) return null;
        const entryId = snapshot.value.messages.at(-1)?.runtimeEntryId ?? null;
        return entryId !== promptBaseline ? entryId : null;
      } catch { return null; }
    };
    const dispatch = await this.withDispatchLock(command.assistantSessionId, async () => {
      signal?.throwIfAborted();
      const existing = this.options.commandRepository.get(command.commandId);
      if (existing) return { receipt: this.replayOrConflict(existing, 'send', fingerprint) };
      const inherited = this.initialContext(command);
      let agentExecution: AssistantAgentExecution | undefined;
      if (command.streamingBehavior) {
        const active = this.activePromptCommandId ? this.options.commandRepository.get(this.activePromptCommandId) : undefined;
        agentExecution = active?.agentExecution;
        if (command.agentId && command.agentId !== agentExecution?.executor.agentId) {
          throw new AssistantTurnCommandServiceError('COMMAND_STATE_MISMATCH', '执行中追加消息必须沿用当前执行者，不能更换智能体。');
        }
      } else if (command.agentId) {
        if (!this.options.resolveAgentExecution) throw new AssistantTurnCommandServiceError('INVALID_REQUEST', '当前会话不支持指定本轮智能体。');
        try { agentExecution = await this.options.resolveAgentExecution(command.agentId); }
        catch (error) { throw new AssistantTurnCommandServiceError('INVALID_REQUEST', error instanceof Error ? error.message : '智能体配置不可用，消息未发送。'); }
      }
      let turnPreparation: CoordinatorTurnPreparation | undefined;
      let assertPreparedSelection: (() => void) | undefined;
      if (agentExecution && !command.streamingBehavior) {
        if (!this.options.adapter.capabilities.turnExecution) throw new AssistantTurnCommandServiceError('INVALID_REQUEST', '当前执行器不支持本轮智能体配置，消息未发送。');
        let prepared: Awaited<ReturnType<CoordinatorAdapter['prepareTurnExecution']>> | undefined;
        try { prepared = await this.options.adapter.prepareTurnExecution(command.assistantSessionId, agentExecution.model, agentExecution.instructions); }
        catch (error) { throw new AssistantTurnCommandServiceError('INVALID_REQUEST', error instanceof Error ? error.message : '智能体模型不可用，消息未发送。'); }
        if (!prepared?.ok) throw new AssistantTurnCommandServiceError('INVALID_REQUEST', prepared?.error.message ?? '当前运行时不支持本轮智能体配置。');
        turnPreparation = prepared.value;
        agentExecution = { ...agentExecution, model: prepared.value.model };
      }
      if (!agentExecution) {
        const prepared = await this.options.validateSelectionForSend?.();
        if (typeof prepared === 'function') assertPreparedSelection = prepared;
      }
      checkImages(turnPreparation);
      assertPreparedSelection?.();
      signal?.throwIfAborted();
      let acceptedHere = false;
      const accept = (prompt = false): AssistantCommandReceipt | undefined => {
        if (acceptedHere) return;
        assertCurrent?.();
        const accepted = this.options.commandRepository.createAccepted({
          ...(prompt && this.options.workBudget ? { workTurnLimits: this.options.workBudget.limits() } : {}),
          ...(command.attachmentDraftId ? { onAccept: repository => {
            const attachments = requireMessageFiles().sendMessageDraft(command.assistantSessionId, command.attachmentDraftId!, command.commandId, repository);
            context = { ...(context ?? { kind: 'attachments' as const, title: '用户附加的文件' }), attachments };
          } } : {}),
          ...(agentExecution ? { agentExecution } : {}),
          commandId: command.commandId,
          assistantSessionId: command.assistantSessionId,
          kind: 'send',
          payloadFingerprint: fingerprint,
          runtimeSessionId: binding.runtimeSessionId,
        });
        if (!accepted.event) return this.replayOrConflict(accepted.receipt, 'send', fingerprint);
        acceptedHere = true;
        this.options.eventStream.publish(accepted.event);
      };
      const rejectDispatch = (code: string, message: string) => ({
        receipt: accept() ?? this.reject(command.commandId, code, message),
      });

      const activePromptCommandId = this.activePromptCommandId;
      const activePrompt = activePromptCommandId
        ? this.options.commandRepository.get(activePromptCommandId)
        : undefined;
      const promptClaimed = activePromptCommandId !== null && activePrompt?.status !== 'terminal';
      const streaming = this.options.adapter.isStreaming(command.assistantSessionId);
      if (!streaming.ok) {
        return rejectDispatch(streaming.error.code, streaming.error.message);
      }

      // prompt 已占用但 Pi 尚未 streaming 时，队列动作还没有安全的接收点。
      if (promptClaimed && !streaming.value) {
        return rejectDispatch(
          'COMMAND_STATE_MISMATCH',
          '上一条消息已被 Pi 接受，但尚未进入可追加状态。',
        );
      }

      if (!streaming.value && command.streamingBehavior) {
        return rejectDispatch(
          'COMMAND_STATE_MISMATCH',
          '会话空闲时不能使用 steer 或 followUp。',
        );
      }
      if (streaming.value && !command.streamingBehavior) {
        return rejectDispatch(
          'COMMAND_STATE_MISMATCH',
          '会话运行中必须明确选择 steer 或 followUp。',
        );
      }

      const images = imageCount ? await this.prepareImages(command.assistantSessionId, command.imageIds ?? [], dailyImageIds) : [];
      // 模型和图片准备可能等待；来源引用在受理前再次核对，不沿用过期目录。
      if (command.quote?.sourceKind === 'file' && command.quote.quoteKind === 'source') quote = await this.validateQuoteSource(command, binding.runtimeSessionId);
      // 无图命令维持原准入顺序；含图命令须等最终图片能力检查通过才受理。
      if (!imageCount) {
        assertPreparedSelection?.();
        signal?.throwIfAborted();
        const replay = accept(!command.streamingBehavior);
        if (replay) return { receipt: replay };
      }
      const prepareHandoff = (): { receipt: AssistantCommandReceipt } | { outgoing: { text: string; skill?: CoordinatorSkill } } => {
        // 图片能力拒绝不受理；MCP 与技能的文本准备则必须绑定到已受理的命令。
        checkImages();
        const replay = accept(!command.streamingBehavior);
        if (replay) return { receipt: replay };
        if (command.quote?.sourceKind === 'mcp') this.options.assertMcpQuoteForDispatch?.(command.quote, command.commandId);
        const outgoing = this.options.prepareText?.(command.text, command.commandId) ?? { text: command.text };
        this.options.images?.retain(command.assistantSessionId, command.imageIds ?? []);
        return { outgoing };
      };

      if (command.streamingBehavior) {
        const behavior = command.streamingBehavior;
        const dispatchQueue = (): { receipt: AssistantCommandReceipt } | { queue: ReturnType<CoordinatorAdapter['steer']> } => {
          assertPreparedSelection?.();
          signal?.throwIfAborted();
          // 图片准备或认证可能等待；只能追加到原 prompt，最终复核到 Pi 入队之间不得 await。
          const currentPrompt = activePromptCommandId
            ? this.options.commandRepository.get(activePromptCommandId)
            : undefined;
          const currentStreaming = this.options.adapter.isStreaming(command.assistantSessionId);
          if (
            !activePromptCommandId ||
            this.activePromptCommandId !== activePromptCommandId || this.workBudget?.stopping(activePromptCommandId) ||
            currentPrompt?.kind !== 'send' || currentPrompt.status === 'terminal' ||
            !currentStreaming.ok || !currentStreaming.value
          ) {
            return { receipt: accept() ?? this.reconcileFailure(command.commandId, 'COMMAND_STATE_MISMATCH',
              '原运行已结束或不再可追加，消息未入队；不会改派到新的运行。') };
          }
          const prepared = prepareHandoff();
          if ('receipt' in prepared) return prepared;
          const { outgoing } = prepared;
          // 在任何交接事件和 adapter 调用前撤销，避免异步入队期间借用旧本机来源。
          if (!localPrompt) this.activePromptLocal = false;
          if (!terminalAccessAllowed) this.activePromptTerminalAccessAllowed = false;
          const handed = this.options.commandRepository.markHandedToPi(command.commandId, behavior);
          if (directUser && handed.event) this.recordUserMessage(command, handed.event.occurredAt);
          this.options.eventStream.publish(handed.event);
          return { queue: behavior === 'steer'
            ? this.options.adapter.steer(command.assistantSessionId, outgoing.text, quote, context, images, outgoing.skill)
            : this.options.adapter.followUp(command.assistantSessionId, outgoing.text, quote, context, images, outgoing.skill) };
        };
        let result: Awaited<ReturnType<CoordinatorAdapter['steer']>>;
        try {
          const dispatched = agentExecution && this.options.withAgentSelectionForSend
            ? (await this.options.withAgentSelectionForSend(agentExecution, dispatchQueue)).value
            : this.options.withSelectionForSend ? (await this.options.withSelectionForSend(dispatchQueue)).value : dispatchQueue();
          if ('receipt' in dispatched) return { receipt: dispatched.receipt };
          result = await dispatched.queue;
        } catch (error) {
          const detail = assistantExecutionError('RUNTIME_OPERATION_FAILED', error);
          if (this.options.commandRepository.get(command.commandId)?.dispatchMode === behavior) {
            return { receipt: this.reconcileFailure(command.commandId, 'RUNTIME_OPERATION_FAILED', detail?.message ?? '队列操作失败，原因未提供。') };
          }
          if (!acceptedHere && error instanceof AssistantTurnCommandServiceError) throw error;
          return rejectDispatch('COMMAND_STATE_MISMATCH', (error instanceof SkillError ? error.message : detail?.message) ?? '模型配置或认证在 handoff 前变化，消息未发送。');
        }
        if (!result.ok) {
          return { receipt: this.reconcileFailure(command.commandId, result.error.code, result.error.message) };
        }
        // 追加的消息说的“这个”以追加时的界面为准；只接受发起这一轮的窗口带来的视图。
        if (view && this.activePromptCommandId !== null && windowId !== null && windowId === this.activePromptWindowId) {
          this.activePromptView = view;
        }
        return { receipt: this.reconcile(command.commandId, 'accepted') };
      }

      const dispatchPrompt = (prepared?: CoordinatorTurnPreparation) => {
        assertPreparedSelection?.();
        if (prepared) turnPreparation = prepared;
        this.options.authorizeSend?.(command);
        signal?.throwIfAborted();
        const associatedProject = this.options.readAssociatedProject?.();
        turnPreparation?.activate();
        const handoff = prepareHandoff();
        if ('receipt' in handoff) { turnPreparation?.restore(); return handoff; }
        const { outgoing } = handoff;
        const handed = this.options.commandRepository.markHandedToPi(command.commandId, 'prompt');
        if (directUser && handed.event) this.recordUserMessage(command, handed.event.occurredAt);
        this.options.eventStream.publish(handed.event);
        // prompt() 在真正进入 streaming 前可能异步预处理；先占用会话，阻止第二个空闲 prompt。
        this.activePromptCommandId = command.commandId;
        this.workBudget?.start(command.commandId);
        this.activePromptWindowId = windowId;
        this.activePromptView = view;
        this.activePromptLocal = localPrompt;
        this.activePromptTerminalAccessAllowed = terminalAccessAllowed;
        // 提议的结果在这一轮开始时由服务端写入：与正文同一次交给 Pi，取出与交出之间没有 await。
        const notice = this.options.takeServerNotice?.();
        // 空错误消息不会进入可读历史；锚点必须取本轮新增的可见消息，避免借用上一轮或不可见 entry。
        const baseline = this.options.adapter.readActiveBranch(command.assistantSessionId);
        promptBaseline = baseline.ok ? baseline.value.messages.at(-1)?.runtimeEntryId ?? null : undefined;
        if (promptBaseline !== undefined) {
          this.options.commandRepository.preparePromptAnchor(command.commandId, promptBaseline);
          const subscription = this.options.adapter.subscribe(command.assistantSessionId, event => {
            if (event.type === 'coordinator.run.started' || event.type === 'coordinator.message.started' || event.type === 'coordinator.message.ended') {
              this.capturePromptAnchor(command.commandId);
            }
          });
          if (subscription.ok) stopAnchorTracking = subscription.value;
        }
        // 提示是附属数据，写入失败不能中断已交接的 prompt。
        try { this.options.onPromptStarted?.(command.commandId, command.text, turnPreparation?.model); }
        catch { /* 本轮继续执行。 */ }
        // 调用发生在 SQLite 事务外；Promise 在释放 dispatch lock 后等待 settled。
        const promptContext = inherited || context || associatedProject !== undefined
          ? { inherited, current: context, ...(associatedProject !== undefined ? { associatedProject } : {}) }
          : undefined;
        const prompt: ReturnType<CoordinatorAdapter['prompt']> = (this.workBudget?.stopping(command.commandId)
          ? Promise.resolve({ ok: true, value: { status: 'cancelled' } } as const)
          : this.options.adapter.prompt(command.assistantSessionId, outgoing.text, quote, promptContext, notice, images, outgoing.skill))
          .finally(() => turnPreparation?.restore());
        this.capturePromptAnchor(command.commandId);
        return { runPromise: prompt };
      };
      try {
        return agentExecution && this.options.withAgentSelectionForSend
          ? (await this.options.withAgentSelectionForSend(agentExecution, dispatchPrompt)).value
          : this.options.withSelectionForSend ? (await this.options.withSelectionForSend(dispatchPrompt)).value : dispatchPrompt();
      } catch (error) {
        let failure = error;
        try { turnPreparation?.restore(); }
        catch { failure = new Error('本轮配置收尾未能确认，当前运行时已禁止继续发送，请重启应用后核对。'); }
        stopAnchorTracking?.();
        const detail = assistantExecutionError('RUNTIME_OPERATION_FAILED', failure);
        if (this.activePromptCommandId === command.commandId) {
          this.workBudget?.close(command.commandId);
          this.activePromptCommandId = null;
          this.activePromptWindowId = null;
          this.activePromptView = null;
          this.activePromptLocal = false;
          this.activePromptTerminalAccessAllowed = false;
          return { receipt: this.reconcileFailure(command.commandId, 'RUNTIME_OPERATION_FAILED', detail?.message ?? '执行失败，原因未提供。', runAnchor()) };
        }
        if (!acceptedHere && failure instanceof AssistantTurnCommandServiceError) throw failure;
        return rejectDispatch('COMMAND_STATE_MISMATCH', (error instanceof SkillError ? error.message : detail?.message) ?? '模型配置或认证在 handoff 前变化，消息未发送。');
      }
    });

    if ('receipt' in dispatch) return dispatch.receipt;

    try {
      let result;
      try {
        result = await dispatch.runPromise;
      } finally {
        if (this.workBudget?.stopping(command.commandId)) {
          const error = await this.workBudget.failure(command.commandId);
          if (error) this.options.workBudget?.publishFailure(command.commandId, error);
        }
      }
      if (!result.ok) {
        return this.reconcileFailure(command.commandId, result.error.code, result.error.message, runAnchor());
      }
      const outcome: AssistantCommandTerminalOutcome = result.value.status === 'completed'
        ? 'succeeded'
        : result.value.status;
      return this.reconcile(
        command.commandId,
        outcome,
        runAnchor(),
        outcome === 'failed' ? result.value.error : undefined,
      );
    } catch (error) {
      const detail = assistantExecutionError('RUNTIME_OPERATION_FAILED', error);
      return this.reconcileFailure(command.commandId, 'RUNTIME_OPERATION_FAILED', detail?.message ?? '执行失败，原因未提供。', runAnchor());
    } finally {
      stopAnchorTracking?.();
      this.workBudget?.close(command.commandId);
      this.abortDispatches.delete(command.commandId);
      if (this.activePromptCommandId === command.commandId) {
        this.activePromptCommandId = null;
        this.activePromptWindowId = null;
        this.activePromptView = null;
        this.activePromptLocal = false;
        this.activePromptTerminalAccessAllowed = false;
        // 回执与 Pi 已收尾后再通知，读取方此时才能看到真实空闲。
        this.options.onRunningChanged?.();
      }
    }
  }

  private async prepareImages(sessionId: string, imageIds: readonly string[], dailyImageIds: readonly string[]): Promise<CoordinatorImage[]> {
    const images = this.options.images;
    if (!images) throw new AssistantTurnCommandServiceError('INVALID_REQUEST', '图片输入不可用。');
    const daily = this.options.dailyImages;
    try {
      const [manual, referenced] = await Promise.all([
        Promise.all(imageIds.map(id => images.read(sessionId, id))),
        Promise.all(dailyImageIds.map(async id => {
          if (!daily) throw new AssistantTurnCommandServiceError('INVALID_REQUEST', '事项图片服务不可用，消息未发送。');
          return daily.read(id);
        })),
      ]);
      const bytes = [...manual, ...referenced].reduce((sum, { data }) => sum + data.length, 0);
      if (bytes > IMAGE_LIMITS.totalBytes) {
        const label = dailyImageIds.length ? '含事项图片的总大小' : '图片总大小';
        throw new AssistantTurnCommandServiceError('INVALID_REQUEST', `${label}超过 20 MiB，超出 ${bytes - IMAGE_LIMITS.totalBytes} 字节。`);
      }
      // 事项副本不占用草稿图片额度；会话图片库按会话和内容去重。
      const copied = [];
      for (const { data } of referenced) copied.push({ image: await images.upload(sessionId, data, true), data });
      return [...manual, ...copied].map(({ image, data }) => ({ id: image.id, mimeType: image.mimeType, data: data.toString('base64') }));
    } catch (error) {
      if (error instanceof DailyError || error instanceof ImageError) {
        throw new AssistantTurnCommandServiceError('INVALID_REQUEST', `${error instanceof DailyError ? '事项图片：' : ''}${error.message}`);
      }
      throw error;
    }
  }

  private async executeCancel(
    command: CancelAssistantTurnCommand,
    fingerprint: string,
  ): Promise<AssistantCommandReceipt> {
    const binding = await this.options.sessionService.initialize();
    const existing = this.options.commandRepository.get(command.commandId);
    if (existing) return this.replayOrConflict(existing, 'cancel', fingerprint);

    const accepted = this.options.commandRepository.createAccepted({
      commandId: command.commandId,
      assistantSessionId: command.assistantSessionId,
      kind: 'cancel',
      payloadFingerprint: fingerprint,
      runtimeSessionId: binding.runtimeSessionId,
    });
    this.options.eventStream.publish(accepted.event);

    const targetPromptCommandId = this.activePromptCommandId;
    const targetPromptReceipt = targetPromptCommandId
      ? this.options.commandRepository.get(targetPromptCommandId)
      : undefined;
    const targetedActivePrompt = targetPromptReceipt?.kind === 'send' &&
      targetPromptReceipt.status !== 'terminal';

    const dispatch = await this.withDispatchLock(command.assistantSessionId, async () => {
      if (!targetPromptCommandId || !targetedActivePrompt) {
        return { receipt: this.rejectNoActiveTurn(command.commandId) };
      }

      const sharedAbort = this.abortDispatches.get(targetPromptCommandId);
      if (sharedAbort) {
        const handed = this.options.commandRepository.markHandedToPi(command.commandId, 'abort');
        this.options.eventStream.publish(handed.event);
        return { abortPromise: sharedAbort };
      }

      const currentPrompt = this.options.commandRepository.get(targetPromptCommandId);
      if (
        this.activePromptCommandId !== targetPromptCommandId ||
        currentPrompt?.status === 'terminal'
      ) {
        return { receipt: this.rejectNoActiveTurn(command.commandId) };
      }

      const streaming = this.options.adapter.isStreaming(command.assistantSessionId);
      if (!streaming.ok || !streaming.value || this.workBudget?.stopping(targetPromptCommandId)) {
        return { receipt: this.rejectNoActiveTurn(command.commandId) };
      }
      const handed = this.options.commandRepository.markHandedToPi(command.commandId, 'abort');
      this.options.eventStream.publish(handed.event);
      this.workBudget?.close(targetPromptCommandId);
      return { abortPromise: this.abortPrompt(targetPromptCommandId) };
    });

    if ('receipt' in dispatch) return dispatch.receipt;
    const result = await dispatch.abortPromise;
    return result.ok
      ? this.reconcile(command.commandId, 'accepted')
      : this.reconcileFailure(command.commandId, result.error.code, result.error.message);
  }

  private abortPrompt(commandId: string) {
    const abort = Promise.all([
      this.options.adapter.abort(this.assistantSessionId),
      this.options.stopExecution?.(this.assistantSessionId, commandId),
    ]).then(([result]) => result);
    this.abortDispatches.set(commandId, abort);
    return abort;
  }

  private replayOrConflict(
    receipt: StoredAssistantCommandReceipt,
    kind: 'send' | 'cancel',
    fingerprint: string,
  ): AssistantCommandReceipt {
    if (receipt.kind !== kind || receipt.payloadFingerprint !== fingerprint) {
      throw new AssistantTurnCommandServiceError(
        'COMMAND_ID_CONFLICT',
        'commandId 已被不同请求使用。',
        publicReceipt(receipt),
      );
    }
    return publicReceipt(receipt);
  }

  private reject(commandId: string, code: string, message: string): AssistantCommandReceipt {
    const mutation = this.options.commandRepository.reject(commandId, { code, message });
    this.options.eventStream.publish(mutation.event);
    return publicReceipt(mutation.receipt);
  }

  private rejectNoActiveTurn(commandId: string): AssistantCommandReceipt {
    return this.reject(
      commandId,
      'COMMAND_STATE_MISMATCH',
      '当前没有可取消的 Multivac 运行。',
    );
  }

  private reconcileFailure(commandId: string, code: string, message: string, runtimeEntryId?: string | null): AssistantCommandReceipt {
    const mutation = this.options.commandRepository.reconcile(commandId, 'failed',
      assistantExecutionError(code, message), runtimeEntryId);
    this.options.eventStream.publish(mutation.event);
    return publicReceipt(mutation.receipt);
  }

  private reconcile(
    commandId: string,
    outcome: AssistantCommandTerminalOutcome,
    runtimeEntryId?: string | null,
    error?: AssistantExecutionError,
  ): AssistantCommandReceipt {
    const mutation = this.options.commandRepository.reconcile(
      commandId,
      outcome,
      outcome === 'failed' && error ? assistantExecutionError(error.code, error.message) : undefined,
      runtimeEntryId,
    );
    this.options.eventStream.publish(mutation.event);
    return publicReceipt(mutation.receipt);
  }

  private validateSend(command: SendAssistantMessageCommand): void {
    this.validateSession(command.assistantSessionId);
    if (command.agentId && !this.options.resolveAgentExecution) throw new AssistantTurnCommandServiceError('INVALID_REQUEST', '当前会话不支持指定本轮智能体。');
    if (!command.text.trim() && !command.imageIds?.length && !command.attachmentDraftId) {
      throw new AssistantTurnCommandServiceError('INVALID_REQUEST', '消息正文不能为空。');
    }
    if ((command.imageIds?.length ?? 0) > IMAGE_LIMITS.count || new Set(command.imageIds).size !== (command.imageIds?.length ?? 0)) throw new AssistantTurnCommandServiceError('INVALID_REQUEST', '图片最多四张且不能重复。');
    if (Buffer.byteLength(command.text, 'utf8') > ASSISTANT_DRAFT_MAX_UTF8_BYTES) {
      throw new AssistantTurnCommandServiceError('INVALID_REQUEST', '消息正文超过 12 KiB UTF-8 上限。');
    }
    if (command.contextRefs.length !== 0 && !this.options.resolveContext) {
      throw new AssistantTurnCommandServiceError('INVALID_REQUEST', '当前会话不接受上下文引用。');
    }
  }

  /** 会话还没有用户消息且以 prompt 发送时，取得首轮上下文。 */
  private initialContext(command: SendAssistantMessageCommand): CoordinatorParentSessionContext | undefined {
    if (!this.options.resolveInitialContext || command.streamingBehavior) return undefined;
    const snapshot = this.options.adapter.readActiveBranch(command.assistantSessionId);
    if (!snapshot.ok || snapshot.value.messages.some((message) => message.role === 'user')) return undefined;
    return this.options.resolveInitialContext();
  }

  /**
   * 核对引用来源并转换为交给 Pi 的引用。同会话引用对照本会话的可读历史；
   * 跨会话引用对照来源会话的可读历史，会话名以注册表为准，不采用客户端提供的名称。
   */
  private async validateQuoteSource(
    command: SendAssistantMessageCommand,
    runtimeSessionId: string,
  ): Promise<CoordinatorQuote | undefined> {
    const quote = command.quote;
    if (!quote) return undefined;
    if (quote.sourceKind === 'mcp') {
      if (!this.options.resolveMcpQuote || !this.options.assertMcpQuoteForDispatch) throw new AssistantTurnCommandServiceError('INVALID_REQUEST', '当前会话不接受 MCP 资源引用。');
      try { return this.options.resolveMcpQuote(quote); }
      catch (error) { throw new AssistantTurnCommandServiceError('INVALID_REQUEST', (error as Error).message); }
    }
    if (quote.sourceKind === 'book') {
      if (!this.options.resolveBookQuote) throw new AssistantTurnCommandServiceError('INVALID_REQUEST', '当前会话不接受书籍引用。');
      try { return await this.options.resolveBookQuote(quote); }
      catch (error) { throw new AssistantTurnCommandServiceError('INVALID_REQUEST', (error as Error).message); }
    }
    if (quote.sourceKind === 'file') {
      if (quote.quoteKind === 'source' && quote.sourceSessionId !== command.assistantSessionId) throw new AssistantTurnCommandServiceError('INVALID_REQUEST', '文件来源只能加入所属工作会话。');
      if (!this.options.resolveFileQuote) throw new AssistantTurnCommandServiceError('INVALID_REQUEST', '当前会话不接受文件引用。');
      try { return await this.options.resolveFileQuote(quote); }
      catch (reason) { throw new AssistantTurnCommandServiceError('INVALID_REQUEST', reason instanceof Error ? reason.message : '文件引用来源无法核对。'); }
    }

    const crossSession = quote.sourceSessionId !== undefined && quote.sourceSessionId !== command.assistantSessionId;
    let source: QuoteSourceSession;
    if (crossSession) {
      if (!this.options.resolveQuoteSource) {
        throw new AssistantTurnCommandServiceError('INVALID_REQUEST', '当前会话不接受来自其他会话的引用。');
      }
      source = await this.options.resolveQuoteSource(quote.sourceSessionId!);
    } else {
      const snapshot = this.options.adapter.readActiveBranch(command.assistantSessionId);
      if (!snapshot.ok || snapshot.value.runtimeSessionId !== runtimeSessionId) {
        throw new AssistantTurnCommandServiceError(
          'INVALID_REQUEST',
          '引用来源暂时无法核对，消息未发送，请稍后重试。',
        );
      }
      source = {
        sessionId: command.assistantSessionId, title: '', runtimeSessionId, messages: snapshot.value.messages,
      };
    }

    const rejection = validateAssistantQuote(quote, { runtimeSessionId: source.runtimeSessionId, messages: source.messages });
    if (rejection) {
      throw new AssistantTurnCommandServiceError(rejection.code, rejection.message);
    }
    return {
      sourceRuntimeEntryId: quote.sourceRuntimeEntryId,
      sourceRole: quote.sourceRole,
      text: quote.text,
      ...(crossSession
        ? { source: { sessionId: source.sessionId, title: source.title, runtimeSessionId: source.runtimeSessionId } }
        : {}),
    };
  }

  private validateSession(assistantSessionId: string): void {
    if (assistantSessionId !== this.assistantSessionId) {
      throw new AssistantTurnCommandServiceError(
        'ASSISTANT_SESSION_BINDING_MISMATCH',
        '命令的 assistantSessionId 与目标会话不一致。',
      );
    }
  }

  private singleFlight(
    commandId: string,
    kind: 'send' | 'cancel',
    fingerprint: string,
    operation: () => Promise<AssistantCommandReceipt>,
  ): Promise<AssistantCommandReceipt> {
    const existing = this.inFlight.get(commandId);
    if (existing) {
      if (existing.kind !== kind || existing.fingerprint !== fingerprint) {
        return Promise.reject(new AssistantTurnCommandServiceError(
          'COMMAND_ID_CONFLICT',
          'commandId 已被不同请求使用。',
        ));
      }
      return existing.promise;
    }
    const promise = operation().finally(() => {
      if (this.inFlight.get(commandId)?.promise === promise) this.inFlight.delete(commandId);
    });
    this.inFlight.set(commandId, { kind, fingerprint, promise });
    return promise;
  }

  private async withDispatchLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    if (this.options.operationLock) return this.options.operationLock.run(operation);
    const previous = this.dispatchLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const chain = previous.then(() => current);
    this.dispatchLocks.set(key, chain);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.dispatchLocks.get(key) === chain) this.dispatchLocks.delete(key);
    }
  }
}
