import type { AssistantCommandAnchor, AssistantExecutor, AssistantMessageView, AssistantRunTraceView } from '@multivac/contracts';
import type { VisibleAssistantMessage } from './streaming-messages.js';

/** 已知命令优先，其次用同一轮的正文位置或历史锚点。 */
export function messageBelongsToCommand(
  message: VisibleAssistantMessage,
  commandId: string,
  trace: AssistantRunTraceView | undefined,
  anchors: readonly AssistantCommandAnchor[],
): boolean {
  if (message.commandId) return message.commandId === commandId;
  return Boolean(message.runtimeMessageId && trace?.entries.some(entry =>
    entry.kind === 'message' && entry.messageId === message.runtimeMessageId)) ||
    anchors.some(anchor => anchor.commandId === commandId && anchor.runtimeEntryId === message.runtimeEntryId);
}

/** 只沿命令和 Pi 消息身份关联，不按正文、名称或时间猜测执行者。 */
export function messageExecutor(
  message: Pick<AssistantMessageView, 'runtimeEntryId' | 'runtimeMessageId'> & { commandId?: string | null },
  traces: readonly AssistantRunTraceView[],
  anchors: readonly AssistantCommandAnchor[],
  executors: Readonly<Record<string, AssistantExecutor>>,
): AssistantExecutor | undefined {
  if (message.commandId && executors[message.commandId]) return executors[message.commandId];
  const trace = message.runtimeMessageId ? traces.find(candidate => candidate.entries.some(entry =>
    (entry.kind === 'message' || entry.kind === 'user') && entry.messageId === message.runtimeMessageId)) : undefined;
  if (trace) return trace.executor ?? executors[trace.commandId];
  const anchor = anchors.find(candidate => candidate.runtimeEntryId === message.runtimeEntryId);
  return anchor?.executor ?? (anchor ? executors[anchor.commandId] : undefined);
}
