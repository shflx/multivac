import type {
  AssistantCommandKind,
  AssistantExecutor,
  CoordinatorModelConfig,
  AssistantExecutionError,
  AssistantCommandReceipt,
  AssistantCommandTerminalOutcome,
  AssistantPublicEvent,
  AssistantToolResult,
  ToolAuthorizationApproval,
  ToolAuthorizationReview,
  ToolAuthorizationStatus,
  Preferences,
} from '@multivac/contracts';
import type { TaskAttachmentRepository } from '../tasks/task-attachment.js';

export type AssistantDispatchMode = 'prompt' | 'steer' | 'followUp' | 'abort';

/** 私有受理快照，客户端只传 agentId；执行配置不来自客户端。 */
export interface AssistantAgentExecution {
  executor: AssistantExecutor;
  model: CoordinatorModelConfig;
  instructions: string;
}

export interface StoredAssistantCommandReceipt extends AssistantCommandReceipt {
  agentExecution?: AssistantAgentExecution;
  payloadFingerprint: string;
  dispatchMode: AssistantDispatchMode | null;
}

export type WorkTurnLimits = Required<Pick<Preferences, 'workTurnMillis' | 'workTurnOutputBytes'>>;

export interface CreateAssistantCommandInput {
  workTurnLimits?: WorkTurnLimits;
  /** 只在受理事务内提供绑定到该事务的附件仓储。 */
  onAccept?: (attachments: TaskAttachmentRepository) => void;
  commandId: string;
  assistantSessionId: string;
  kind: AssistantCommandKind;
  payloadFingerprint: string;
  runtimeSessionId: string;
  agentExecution?: AssistantAgentExecution;
}

export interface AssistantCommandEventMutation {
  receipt: StoredAssistantCommandReceipt;
  event: AssistantPublicEvent | null;
}

export interface AssistantCommandRepository {
  get(commandId: string): StoredAssistantCommandReceipt | undefined;
  listNonTerminal(assistantSessionId: string): StoredAssistantCommandReceipt[];
  /** 带 Pi entry 锚点的命令，供前端把工具执行记录放回所属 Turn。 */
  listCommandAnchors(assistantSessionId: string): AssistantCommandAnchor[];
  /** prompt 交出前保存历史边界，用户消息落盘后保存其真实身份；不依赖正文或时间猜测。 */
  preparePromptAnchor(commandId: string, baselineRuntimeEntryId: string | null): void;
  getPromptAnchor(commandId: string): { baselineRuntimeEntryId: string | null; userRuntimeEntryId: string | null } | undefined;
  anchorPrompt(commandId: string, userRuntimeEntryId: string): void;
  createAccepted(input: CreateAssistantCommandInput): AssistantCommandEventMutation;
  reject(
    commandId: string,
    error: { code: string; message: string },
  ): AssistantCommandEventMutation;
  markHandedToPi(
    commandId: string,
    dispatchMode: AssistantDispatchMode,
  ): AssistantCommandEventMutation;
  markRunning(commandId: string, runtimeTurnRef: string | null): AssistantCommandEventMutation;
  reconcile(
    commandId: string,
    terminalOutcome: AssistantCommandTerminalOutcome,
    error?: { code: string; message: string },
    runtimeEntryId?: string | null,
  ): AssistantCommandEventMutation;
}

export interface AppendAssistantPublicEventInput {
  sourceKey: string;
  assistantSessionId: string;
  commandId: string | null;
  type: AssistantPublicEvent['type'];
  data: AssistantPublicEvent['data'];
  occurredAt: string;
}

export type AssistantProjectionReceiptUpdate =
  | {
      type: 'running';
      commandId: string;
      runtimeTurnRef: string | null;
    }
  | {
      type: 'terminal';
      commandId: string;
      terminalOutcome: Extract<AssistantCommandTerminalOutcome, 'succeeded' | 'failed' | 'cancelled'>;
      error?: AssistantExecutionError;
    };

export interface AssistantProjectionMutation {
  event: AssistantPublicEvent | null;
  receipt: StoredAssistantCommandReceipt | null;
}

/** 工具事件在投影表内的最小读取形状；正文只由显式字段承载。 */
export interface ToolExecutionProjection {
  commandId: string | null;
  toolCallId: string;
  /** 该工具调用对应的事件水位（结束事件优先）。 */
  cursor: string;
  toolName: string;
  startedAt: string;
  endedAt: string | null;
  isError: boolean;
  inputText: string | null;
  inputTruncated: boolean;
  /** 该工具调用最近一次授权请求；没有请求授权时为 null。 */
  authorization: {
    requestId: string;
    status: ToolAuthorizationStatus;
    decidedAt: string | null;
    /** 批准的范围与来源；未批准时为 null。 */
    approval: ToolAuthorizationApproval | null;
    /** 独立审核的事实；未经审核时缺失。 */
    review?: ToolAuthorizationReview;
  } | null;
  /** 内部工具成功时公开的结果（摘要与对象）；其余调用为 null。 */
  result: AssistantToolResult | null;
}

export interface RunTraceProjection {
  commandId: string;
  executor?: AssistantExecutor;
  cursor: string;
  status: 'running' | 'succeeded' | 'failed' | 'cancelled';
  error?: AssistantExecutionError;
  entries: Array<
    | { kind: 'thinking'; cursor: string; text: string; truncated: boolean }
    | { kind: 'tool'; cursor: string; toolCallId: string }
    | { kind: 'message'; cursor: string; messageId: string }
    | { kind: 'user'; cursor: string; messageId: string }
  >;
  thinkingTruncated: boolean;
  startedAt: string;
  endedAt: string | null;
}

export interface AssistantCommandAnchor {
  commandId: string;
  executor?: AssistantExecutor;
  /** 命令终结时 anchor 到的 Pi entry；用于把工具记录放回所属 Turn。 */
  runtimeEntryId: string;
}

export interface AssistantEventRepository {
  streamingEvents?(assistantSessionId: string): AssistantPublicEvent[];
  latestCursor(): string;
  earliestCursor(): string;
  append(input: AppendAssistantPublicEventInput): AssistantPublicEvent | null;
  project(
    input: AppendAssistantPublicEventInput,
    receiptUpdate?: AssistantProjectionReceiptUpdate,
  ): AssistantProjectionMutation;
  /** cursor 全局递增；传入会话 id 时只返回该会话的事件（cursor 之间允许有间隔）。 */
  listAfter(cursor: string, limit?: number, assistantSessionId?: string): AssistantPublicEvent[];
  /** 按 toolCallId 归并，返回 before 之前最近的 limit 条，结果按 cursor 升序。 */
  toolExecutionProjections?(
    assistantSessionId: string,
    limit: number,
    before?: string,
  ): ToolExecutionProjection[];
  /** 单个工具调用的完整投影；不存在时返回 undefined。 */
  toolExecutionProjection?(
    assistantSessionId: string,
    toolCallId: string,
  ): ToolExecutionProjection | undefined;
  /** 最近命令及本页正文明确引用的命令轨迹，按 cursor 升序；额外身份按所属会话核对。 */
  runTraceProjections?(
    assistantSessionId: string,
    limit: number,
    commandIds?: readonly string[],
  ): RunTraceProjection[];
}

export class AssistantEventCursorExpiredError extends Error {
  constructor() {
    super('公共事件游标已失效，需要重新读取会话快照。');
    this.name = 'AssistantEventCursorExpiredError';
  }
}
