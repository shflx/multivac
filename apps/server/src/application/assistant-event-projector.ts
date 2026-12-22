import type { AssistantPublicEvent, CoordinatorAdapterEvent } from '@multivac/contracts';
import { AssistantToolResultSchema, assistantExecutionError, truncateAssistantThinkingDelta } from '@multivac/contracts';
import { checkSchema as Check } from '../modules/validation.js';
import type {
  AssistantEventRepository,
  AssistantProjectionReceiptUpdate,
} from '../modules/sessions/assistant-turn.js';
import type { CoordinatorAdapter } from '../modules/sessions/coordinator-adapter.js';
import { AssistantEventStream } from './assistant-event-stream.js';

export interface AssistantEventProjectorOptions {
  adapter: CoordinatorAdapter;
  eventRepository: AssistantEventRepository;
  eventStream: AssistantEventStream;
  assistantSessionId: string;
  currentPromptCommandId: () => string | null;
  deferTerminal?: (commandId: string) => boolean;
  onHistoryChanged?: () => void;
}

type Projection = Pick<AssistantPublicEvent, 'type' | 'data'>;

function safeProjection(event: CoordinatorAdapterEvent): Projection | null {
  switch (event.type) {
    case 'coordinator.message.delta':
      if (event.channel === 'text') {
        return { type: 'assistant.message.delta', data: {
          runtimeSessionId: event.runtimeSessionId, messageId: event.messageId, delta: event.delta,
        } };
      }
      const thinking = truncateAssistantThinkingDelta(event.delta);
      return { type: 'assistant.thinking.delta', data: {
        runtimeSessionId: event.runtimeSessionId,
        messageId: event.messageId,
        delta: thinking.text,
        deltaTruncated: thinking.truncated,
      } };
    case 'coordinator.unknown':
      return null;
    case 'coordinator.run.started':
      return { type: 'assistant.run.processing', data: {} };
    case 'coordinator.run.ended':
      return null;
    case 'coordinator.turn.started':
      return { type: 'assistant.turn.started', data: { turnRef: event.eventId } };
    case 'coordinator.turn.ended':
      return { type: 'assistant.turn.ended', data: {} };
    case 'coordinator.message.started':
    case 'coordinator.message.ended':
      return {
        type: 'assistant.message.changed',
        data: { messageId: event.messageId, role: event.role },
      };
    case 'coordinator.tool.started':
      return {
        type: 'assistant.tool.started',
        data: {
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          inputText: event.inputText,
          inputTruncated: event.inputTruncated,
        },
      };
    case 'coordinator.tool.updated':
      return {
        type: 'assistant.tool.updated',
        data: { toolCallId: event.toolCallId, toolName: event.toolName },
      };
    case 'coordinator.tool.ended':
      return {
        type: 'assistant.tool.ended',
        data: {
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          isError: event.isError,
          // 公开字段白名单：只有通过契约校验的内部工具结果（摘要与对象）进入公共事件。
          ...(!event.isError && event.result !== undefined && Check(AssistantToolResultSchema, event.result) &&
            (event.toolName === 'native_web_search' ? event.result.nativeSearch !== undefined && !event.result.refs.length && !event.result.receipt : event.result.nativeSearch === undefined)
            ? { result: event.result }
            : {}),
        },
      };
    case 'coordinator.queue.updated':
      return {
        type: 'assistant.queue.updated',
        data: { steeringCount: event.steeringCount, followUpCount: event.followUpCount },
      };
    case 'coordinator.retry.started':
      return {
        type: 'assistant.retry.started',
        data: {
          scope: event.scope,
          attempt: event.attempt,
          maxAttempts: event.maxAttempts,
          delayMs: event.delayMs,
          reason: event.reason,
        },
      };
    case 'coordinator.retry.ended':
      return {
        type: 'assistant.retry.ended',
        data: { scope: event.scope, attempt: event.attempt, outcome: event.outcome },
      };
    case 'coordinator.compaction.started':
      return { type: 'assistant.compaction.started', data: { reason: event.reason } };
    case 'coordinator.compaction.ended':
      return {
        type: 'assistant.compaction.ended',
        data: {
          reason: event.reason,
          status: event.status,
          willRetry: event.willRetry,
          ...(event.errorCode ? { errorCode: event.errorCode } : {}),
        },
      };
    case 'coordinator.run.completed':
      return { type: 'assistant.run.succeeded', data: {} };
    case 'coordinator.run.failed': {
      const error = event.error && assistantExecutionError(event.error.code, event.error.message);
      return { type: 'assistant.run.failed', data: error ? { error } : {} };
    }
    case 'coordinator.run.cancelled':
      return { type: 'assistant.run.cancelled', data: {} };
  }
}

/** runtime 事件逐字段白名单投影；thinking 与正文分开，工具原始 payload 不透传。 */
export class AssistantEventProjector {
  private unsubscribe: (() => void) | undefined;

  constructor(private readonly options: AssistantEventProjectorOptions) {}

  start(): void {
    if (this.unsubscribe) return;
    const subscription = this.options.adapter.subscribe(
      this.options.assistantSessionId,
      (event) => this.project(event),
    );
    if (!subscription.ok) throw new Error(subscription.error.message);
    this.unsubscribe = subscription.value;
  }

  close(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  project(event: CoordinatorAdapterEvent): AssistantPublicEvent | null {
    if (event.assistantSessionId !== this.options.assistantSessionId) return null;
    if (['coordinator.message.ended', 'coordinator.tool.ended', 'coordinator.run.completed', 'coordinator.run.failed', 'coordinator.run.cancelled'].includes(event.type)) this.options.onHistoryChanged?.();
    const projection = safeProjection(event);
    if (!projection) return null;
    const commandId = this.options.currentPromptCommandId();
    const error = event.type === 'coordinator.run.failed' && event.error
      ? assistantExecutionError(event.error.code, event.error.message) : undefined;
    const receiptUpdate: AssistantProjectionReceiptUpdate | undefined = commandId &&
      event.type === 'coordinator.run.started'
      ? { type: 'running', commandId, runtimeTurnRef: event.eventId }
      : commandId && (
          event.type === 'coordinator.run.completed' ||
          event.type === 'coordinator.run.failed' ||
          event.type === 'coordinator.run.cancelled'
        )
        ? {
            type: 'terminal',
            commandId,
            terminalOutcome: event.type === 'coordinator.run.completed'
              ? 'succeeded'
              : event.type === 'coordinator.run.failed'
                ? 'failed'
                : 'cancelled',
            ...(error ? { error } : {}),
          }
        : undefined;
    // 额度停止时由命令服务等待清理核对，再提交唯一终态，不先投影为用户取消。
    if (receiptUpdate?.type === 'terminal' && this.options.deferTerminal?.(receiptUpdate.commandId)) return null;
    const mutation = this.options.eventRepository.project({
      sourceKey: `pi:${event.runtimeSessionId}:${event.sourceInstanceId}:${event.sequence}:${projection.type}`,
      assistantSessionId: event.assistantSessionId,
      commandId,
      type: projection.type,
      data: projection.data,
      occurredAt: event.occurredAt,
    }, receiptUpdate);
    this.options.eventStream.publish(mutation.event);
    return mutation.event;
  }
}
