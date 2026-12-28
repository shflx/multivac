import type { AssistantToolResult } from './internal-tools.js';
import type { AssistantExecutionError } from './assistant-error.js';

export const COORDINATOR_THINKING_LEVELS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export type CoordinatorThinkingLevel = (typeof COORDINATOR_THINKING_LEVELS)[number];
export type CoordinatorModelSource = 'base' | 'controlled';
export type CoordinatorModelEndpointMode = 'fixed' | 'pi-native-dynamic';

/** 执行器（harness）的标识，例如 `pi`；会话只能由创建它的 harness 续接。 */
export type CoordinatorHarnessId = string;

export interface CoordinatorSessionBinding {
  assistantSessionId: string;
  /** 创建并持有该会话的 harness。 */
  harness: CoordinatorHarnessId;
  /** harness 侧的会话身份。 */
  runtimeSessionId: string;
  /** 由所属 harness 解释的会话引用（对 Pi 是会话文件路径）；上层只保存与回传，不解析。 */
  runtimeSessionRef: string;
  updatedAt: string;
  /** 最近一次已对账的模型选择；新会话初始化与切换确认时更新，旧数据缺失时使用基础配置。 */
  modelProvider?: string;
  modelId?: string;
  modelSource?: CoordinatorModelSource;
  modelProtocol?: string;
  modelEndpoint?: string | null;
  modelEndpointMode?: CoordinatorModelEndpointMode;
  modelResolvedEndpoint?: string | null;
  modelProfileId?: string;
}

/**
 * 随本次发送一起交给 Pi 的引用。
 * 只描述 Pi 侧需要的来源锚点与文本，HTTP DTO 的字段不越过运行时边界。
 */
export interface CoordinatorMessageQuote {
  sourceKind?: 'message';
  sourceFile?: never;
  sourceRuntimeEntryId: string;
  sourceRole: 'user' | 'assistant';
  text: string;
  /** 跨会话引用的来源：服务端核对后的会话 id、名称与 Pi session。 */
  source?: {
    sessionId: string;
    title: string;
    runtimeSessionId: string;
  };
}

export interface CoordinatorFileQuote {
  sourceKind: 'file';
  quoteKind?: 'selection' | 'source';
  sourceFile: import('./assistant-session.js').FileQuoteSource;
  text: string;
  source: { sessionId: string; title: string; runtimeSessionId?: never };
  sourceRuntimeEntryId?: never;
  sourceRole?: never;
}
export interface CoordinatorBookQuote {
  sourceKind: 'book'; sourceBook: import('./reading.js').BookReference | import('./reading.js').BookLocation; text: string; sourceTitle: string;
  sourceMessage?: import('./reading.js').ReadingMessageSource; sourceNote?: { id: string; revision: number };
  sourceFile?: never; sourceRuntimeEntryId?: never; sourceRole?: never; source?: never;
}
export type CoordinatorMcpQuote = import('./assistant-session.js').AssistantMcpQuote;
export type CoordinatorQuote = CoordinatorMessageQuote | CoordinatorFileQuote | CoordinatorBookQuote | CoordinatorMcpQuote;

/** 用户明确选择的 Skill：content 为交给模型的说明正文，以独立上下文落入会话，不拼进用户消息。 */
export interface CoordinatorSkill {
  skillId: string;
  version: string;
  label: string;
  content: string;
}

export interface CoordinatorParentSessionContext {
  kind: 'parent-session';
  sessionId: string;
  title: string;
  excerpt: string;
  selection?: string;
}

/**
 * 发送时附带的上下文，作为用户数据交给模型：
 * - focused-session：Multivac 侧栏正在看的会话（工作区的焦点会话），用于理解“这个”；
 * - parent-session：栈式深入时承接的父会话背景与选中内容，只在子会话首轮附带；
 * - focused-project：Multivac 侧栏正在看的项目（设置 · 项目页选中的项目），用于理解“这个”。
 */
export type CoordinatorSessionContext = (
  | { kind: 'attachments'; title: string }
  | { kind: 'daily-items'; items: import('./daily-reference.js').DailyReferenceContextItem[] }
  | { kind: 'note'; title: string; body: string; snapshot: import('./note-assistant.js').NoteSnapshot; topic: import('./note-assistant.js').NoteDiscussion['topic'] }
  | { kind: 'reading'; title: string; reference: import('./reading.js').BookReference; excerpt: string; boundary: import('./reading.js').BookPosition | null; truncated: boolean; discussionExcerpt?: string; referenceKind?: import('./reading.js').ReadingReferenceKind; pageTools?: { contextId: string; previousAvailable: boolean; nextAvailable: boolean }; currentPage?: import('./reading.js').BookReference }
  | { kind: 'focused-task'; taskId: string; title: string; excerpt: string }
  | { kind: 'focused-session'; sessionId: string; title: string; excerpt: string }
  | CoordinatorParentSessionContext
  | {
    kind: 'focused-project';
    projectId: string;
    title: string;
    /** 项目的目录与默认约束摘要。 */
    excerpt: string;
  }) & { attachments?: import('./task-attachment.js').MessageAttachments };

export interface CoordinatorAuthorizedContext {
  referenceId: string;
  label: string;
  content: string;
}

export interface CoordinatorModelConfig {
  provider: string;
  modelId: string;
  thinkingLevel: CoordinatorThinkingLevel;
  /** 旧调用方未声明 source 时仅视为基础 Pi 配置，不能由 protocol 推断来源。 */
  source?: CoordinatorModelSource;
  protocol?: string;
  endpoint?: string | null;
  /** 基础 Azure 委托 Pi 环境优先解析，endpoint 仅为安全 fallback，不是实际解析端点。 */
  endpointMode?: CoordinatorModelEndpointMode;
  resolvedEndpoint?: string | null;
  profileId?: string;
  /** 模型配置中手动设置的推理能力；缺省按 Pi 目录判断。 */
  reasoning?: boolean;
  /** 仅受控 Responses 档案可显式声明。 */
  nativeWebSearch?: boolean;
  /** 缺省按 Pi 目录判断图片输入能力。 */
  imageInput?: boolean;
  /** 受控配置中的手动上下文窗口；缺省沿用 Pi。 */
  contextWindow?: number;
}

export interface CoordinatorRetryConfig {
  enabled: boolean;
  maxRetries: number;
  baseDelayMs: number;
}

export interface CoordinatorCompactionConfig {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
}

export interface CoordinatorRuntimeConfig {
  /** 仅服务端独立委派会话使用；不属于智能体配置。 */
  subagent?: { depth?: 1 | 2; mode: import('./subagent.js').SubagentMode; writeScope: string[]; projectOnly?: boolean };
  readingOnly?: boolean;
  /** 分析本使用独立的只读工具清单。 */
  analysisOnly?: boolean;
  systemPrompt: string;
  /** 置于共享系统前缀与 <cwd> 之后的动态系统后缀（如任务智能体专属指令），便于跨智能体复用公共前缀。 */
  dynamicSystemPrompt?: string;
  authorizedContext: CoordinatorAuthorizedContext[];
  model: CoordinatorModelConfig;
  retry: CoordinatorRetryConfig;
  compaction: CoordinatorCompactionConfig;
}

export interface CoordinatorUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens?: number;
  totalTokens: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
}

export type CoordinatorRunStatus = 'completed' | 'failed' | 'cancelled';

export interface CoordinatorRunResult {
  /** 当前 usage 是 Pi 最后一条已捕获消息的原始 usage，不代表整次 run 的累计值。 */
  status: CoordinatorRunStatus;
  error?: AssistantExecutionError;
  usage?: CoordinatorUsage;
}

export interface CoordinatorSessionReady {
  binding: CoordinatorSessionBinding;
  activeToolNames: string[];
  model: CoordinatorModelState;
  modelConfig: CoordinatorModelConfig;
  diagnostics: CoordinatorDiagnostic[];
  resumedExistingSession: boolean;
}

export interface CoordinatorActionAccepted {
  accepted: true;
}

export interface CoordinatorModelState {
  provider: string;
  modelId: string;
  thinkingLevel: CoordinatorThinkingLevel;
}

export interface CoordinatorModelUpdate {
  model: CoordinatorModelState;
  diagnostics: CoordinatorDiagnostic[];
}

export type CoordinatorDiagnosticCode =
  | 'MODEL_FALLBACK'
  | 'SETTINGS_LOAD_FAILED'
  | 'SETTINGS_PERSIST_FAILED'
  | 'THINKING_LEVEL_ADJUSTED'
  | 'EVENT_LISTENER_FAILED';

export type CoordinatorDiagnostic =
  | {
      code: Exclude<
        CoordinatorDiagnosticCode,
        'THINKING_LEVEL_ADJUSTED' | 'EVENT_LISTENER_FAILED'
      >;
      message: string;
    }
  | {
      code: 'THINKING_LEVEL_ADJUSTED';
      message: string;
      requestedThinkingLevel: CoordinatorThinkingLevel;
      actualThinkingLevel: CoordinatorThinkingLevel;
    }
  | {
      code: 'EVENT_LISTENER_FAILED';
      message: string;
      eventType: CoordinatorAdapterEvent['type'];
    };

export type CoordinatorErrorCode =
  | 'INVALID_CONFIGURATION'
  | 'SESSION_NOT_ACTIVE'
  | 'SESSION_OPEN_FAILED'
  | 'SESSION_BINDING_MISMATCH'
  | 'MODEL_NOT_FOUND'
  | 'MODEL_AUTH_UNAVAILABLE'
  | 'DEFAULT_MODEL_UNAVAILABLE'
  | 'MODEL_SELECTION_RECOVERY_REQUIRED'
  | 'RUNTIME_OPERATION_FAILED';

export interface CoordinatorError {
  code: CoordinatorErrorCode;
  message: string;
  recoverableBinding?: CoordinatorSessionBinding;
}

export type CoordinatorResult<T> =
  | {
      ok: true;
      value: T;
    }
  | {
      ok: false;
      error: CoordinatorError;
    };

interface CoordinatorEventBase {
  eventId: string;
  cursor: string;
  sequence: number;
  sourceInstanceId: string;
  assistantSessionId: string;
  runtimeSessionId: string;
  occurredAt: string;
}

export type CoordinatorRetryOutcome = 'succeeded' | 'failed' | 'cancelled' | 'unknown';

/** 自动重试的原因类别：只公开分类，不公开 Provider 原始错误文本。 */
export type CoordinatorRetryReason = 'network' | 'rate_limit' | 'server' | 'unknown';

export type CoordinatorCompactionStatus = 'succeeded' | 'failed' | 'cancelled';

export type CoordinatorCompactionErrorCode = 'COMPACTION_FAILED';

export type CoordinatorAdapterEvent =
  | (CoordinatorEventBase & {
      type: 'coordinator.run.started';
    })
  | (CoordinatorEventBase & {
      type: 'coordinator.run.ended';
      willRetry: boolean;
    })
  | (CoordinatorEventBase & {
      type: 'coordinator.turn.started';
    })
  | (CoordinatorEventBase & {
      type: 'coordinator.turn.ended';
      usage?: CoordinatorUsage;
    })
  | (CoordinatorEventBase & {
      type: 'coordinator.message.started';
      messageId: string;
      role: 'user' | 'assistant' | 'tool';
    })
  | (CoordinatorEventBase & {
      type: 'coordinator.message.delta';
      messageId: string;
      channel: 'text' | 'thinking';
      delta: string;
    })
  | (CoordinatorEventBase & {
      type: 'coordinator.message.ended';
      messageId: string;
      role: 'user' | 'assistant' | 'tool';
      stopReason?: string;
      usage?: CoordinatorUsage;
    })
  | (CoordinatorEventBase & {
      type: 'coordinator.tool.started';
      toolCallId: string;
      toolName: string;
      argumentKeys: string[];
      inputText: string;
      inputTruncated: boolean;
    })
  | (CoordinatorEventBase & {
      type: 'coordinator.tool.updated';
      toolCallId: string;
      toolName: string;
    })
  | (CoordinatorEventBase & {
      type: 'coordinator.tool.ended';
      toolCallId: string;
      toolName: string;
      isError: boolean;
      /** 内部工具成功时公开的结果（白名单）；投影前还会按契约再校验一次。 */
      result?: AssistantToolResult;
    })
  | (CoordinatorEventBase & {
      type: 'coordinator.queue.updated';
      steeringCount: number;
      followUpCount: number;
    })
  | (CoordinatorEventBase & {
      type: 'coordinator.retry.started';
      scope: 'run' | 'summarization';
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      reason: CoordinatorRetryReason;
    })
  | (CoordinatorEventBase & {
      type: 'coordinator.retry.ended';
      scope: 'run' | 'summarization';
      outcome: CoordinatorRetryOutcome;
      attempt: number;
    })
  | (CoordinatorEventBase & {
      type: 'coordinator.compaction.started';
      reason: 'manual' | 'threshold' | 'overflow';
    })
  | (CoordinatorEventBase & {
      type: 'coordinator.compaction.ended';
      reason: 'manual' | 'threshold' | 'overflow';
      status: CoordinatorCompactionStatus;
      willRetry: boolean;
      errorCode?: CoordinatorCompactionErrorCode;
    })
  | (CoordinatorEventBase & {
      type: 'coordinator.run.completed';
      usage?: CoordinatorUsage;
    })
  | (CoordinatorEventBase & {
      type: 'coordinator.run.failed';
      error?: AssistantExecutionError;
      usage?: CoordinatorUsage;
    })
  | (CoordinatorEventBase & {
      type: 'coordinator.run.cancelled';
      usage?: CoordinatorUsage;
    })
  | (CoordinatorEventBase & {
      type: 'coordinator.unknown';
      sourceType: string;
    });

export type CoordinatorEventListener = (event: CoordinatorAdapterEvent) => void;
