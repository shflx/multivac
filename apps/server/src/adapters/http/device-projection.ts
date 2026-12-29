import {
  assistantToolDisplayName, assistantToolSummary, MessageAttachmentsSchema, ToolAuthorizationRequestSchema,
  type AssistantCommandReceipt, type AssistantMessageView, type AssistantPageState,
  type AssistantPublicEvent, type AssistantRunTraceEntry, type AssistantSessionPageResponse,
  type AssistantToolExecutionDetail, type AssistantToolExecutionListResponse, type AssistantToolExecutionView,
  type AssistantToolResult, type AssistantQuote,
} from '@multivac/contracts';
import { checkSchema } from '../../modules/validation.js';
import type { DeviceScope } from './remote-policy.js';

const visibleTools = new Set([
  'read', 'edit', 'write', 'bash', 'grep', 'find', 'ls', 'native_web_search', 'web_search', 'web_fetch',
  'list_tasks', 'get_task', 'create_task', 'control_task', 'list_task_groups', 'list_inbox', 'get_inbox_request',
  'list_task_attachments', 'read_task_attachment',
]);
const taskTools = new Set(['list_tasks', 'get_task', 'create_task', 'control_task']);
const commandError = { code: 'COMMAND_FAILED', message: '命令未完成，请在电脑上查看详情。' };

// 摘要由动作和状态重新生成；不沿用可能含参数、结果、导航或原始终端引用的展示文案。
function taskResult(name: string, result?: AssistantToolResult): { result?: AssistantToolResult } {
  if (!taskTools.has(name) || !result) return {};
  const refs = result.refs.filter(ref => ref.kind === 'task').map(({ taskId }) => ({ kind: 'task' as const, taskId, label: '任务' }));
  return refs.length ? { result: { summary: assistantToolSummary(name, 'succeeded'), refs } } : {};
}

export function deviceEvent(scope: DeviceScope, event: AssistantPublicEvent): AssistantPublicEvent | null {
  const { assistantSessionId, cursor, eventId, commandId, occurredAt, type } = event;
  const session = scope.current() && scope.session(assistantSessionId);
  if (!session) return null;
  const base = { assistantSessionId, cursor, eventId, commandId, occurredAt };
  switch (type) {
    case 'assistant.command.accepted': return { ...base, type, data: { kind: event.data.kind } };
    case 'assistant.command.handed_to_pi': {
      const { kind, dispatchMode } = event.data;
      return { ...base, type, data: { kind, dispatchMode } };
    }
    case 'assistant.command.rejected': return { ...base, type, data: { error: commandError } };
    case 'assistant.command.reconciled': {
      const { status, terminalOutcome, error } = event.data;
      return { ...base, type, data: { status, terminalOutcome, error: error ? commandError : null } };
    }
    case 'assistant.run.processing': case 'assistant.turn.ended': case 'assistant.run.succeeded':
    case 'assistant.run.failed': case 'assistant.run.cancelled': return { ...base, type, data: {} };
    case 'assistant.turn.started': return { ...base, type, data: { turnRef: event.data.turnRef } };
    case 'assistant.message.delta': {
      const { runtimeSessionId, messageId, delta } = event.data;
      return { ...base, type, data: { runtimeSessionId, messageId, delta } };
    }
    case 'assistant.message.changed': {
      const { messageId, role } = event.data;
      return role === 'user' || role === 'assistant' ? { ...base, type, data: { messageId, role } } : null;
    }
    case 'assistant.tool.started': case 'assistant.tool.updated': case 'assistant.tool.ended': {
      const { toolName, toolCallId } = event.data;
      if (!visibleTools.has(toolName)) return null;
      if (type === 'assistant.tool.started') return { ...base, type, data: { toolName, toolCallId, inputText: '', inputTruncated: true } };
      if (type === 'assistant.tool.updated') return { ...base, type, data: { toolName, toolCallId } };
      const { isError, result } = event.data;
      return { ...base, type, data: { toolName, toolCallId, isError, ...(!isError && taskResult(toolName, result)) } };
    }
    case 'assistant.queue.updated': {
      const { steeringCount, followUpCount } = event.data;
      return { ...base, type, data: { steeringCount, followUpCount } };
    }
    case 'assistant.retry.started': {
      const { scope, attempt, maxAttempts } = event.data;
      return { ...base, type, data: { scope, attempt, maxAttempts } };
    }
    case 'assistant.retry.ended': {
      const { scope, attempt, outcome } = event.data;
      return { ...base, type, data: { scope, attempt, outcome } };
    }
    case 'assistant.compaction.started': return { ...base, type, data: { reason: event.data.reason } };
    case 'assistant.compaction.ended': {
      const { reason, status, willRetry } = event.data;
      return { ...base, type, data: { reason, status, willRetry } };
    }
    case 'assistant.authorization.requested': case 'assistant.authorization.resolved': {
      const { request } = event.data;
      if (session.kind === 'run' || request.sessionId !== assistantSessionId || !checkSchema(ToolAuthorizationRequestSchema, request)) return null;
      const { requestId, sessionId, commandId, toolName, toolCallId, requestedPath, targetPath, workingDirectory,
        status, createdAt, expiresAt, decidedAt, approval, bash } = request;
      // 仅授权卡保留用户作决定必须核对的真实目标及命令，不能用截断后的工具摘要代替。
      return { ...base, type, data: { request: { requestId, sessionId, commandId, toolName, toolCallId, requestedPath,
        targetPath, workingDirectory, status, createdAt, expiresAt, decidedAt, approval, remember: null, ...(bash && { bash }) } } };
    }
    default: return null;
  }
}

function toolView(tool: AssistantToolExecutionView): AssistantToolExecutionView | null {
  const { toolName, toolCallId, commandId, cursor, status, isError, startedAt, endedAt, authorization } = tool;
  if (!visibleTools.has(toolName)) return null;
  return { toolName, toolCallId, commandId, cursor, status, isError, startedAt, endedAt,
    displayName: assistantToolDisplayName(toolName), summary: assistantToolSummary(toolName, status), detail: null,
    authorization: authorization && { requestId: authorization.requestId, status: authorization.status, approval: authorization.approval },
    ...(status === 'succeeded' && taskResult(toolName, tool.result)) };
}

export function deviceToolDetail(tool: AssistantToolExecutionDetail): AssistantToolExecutionDetail | null {
  const view = toolView(tool);
  return view && { ...view, inputText: '', inputTruncated: true };
}

export function deviceTools(page: AssistantToolExecutionListResponse): AssistantToolExecutionListResponse {
  const { assistantSessionId, hasMore, nextBefore, latestCursor } = page;
  return { assistantSessionId, hasMore, nextBefore, latestCursor, tools: page.tools.map(toolView).filter(tool => tool !== null) };
}

export function deviceReceipt(receipt: AssistantCommandReceipt): AssistantCommandReceipt {
  const { assistantSessionId, commandId, kind, status, terminalOutcome, runtimeSessionId, runtimeEntryId, runtimeTurnRef, createdAt, updatedAt } = receipt;
  return { assistantSessionId, commandId, kind, status, terminalOutcome, runtimeSessionId, runtimeEntryId, runtimeTurnRef,
    createdAt, updatedAt, error: receipt.error ? commandError : null };
}

function messageQuote(sessionId: string, quote?: AssistantQuote | null) {
  if (!quote || (quote.sourceKind !== undefined && quote.sourceKind !== 'message') ||
      (quote.sourceSessionId !== undefined && quote.sourceSessionId !== sessionId)) return null;
  const { sourceRuntimeSessionId, sourceRuntimeEntryId, sourceRole, text } = quote;
  return { sourceRuntimeSessionId, sourceRuntimeEntryId, sourceRole, text } satisfies AssistantQuote;
}

export function deviceState(sessionId: string, state: AssistantPageState): AssistantPageState | null {
  const { draft, revision, anchorEntryId, anchorOffsetPx, agentId } = state;
  const quote = messageQuote(sessionId, state.quote);
  if (state.dailyItems || (state.quote && !quote)) return null;
  return { draft, revision, anchorEntryId, anchorOffsetPx, agentId: agentId ?? null, quote };
}

function messageView(sessionId: string, message: AssistantMessageView): AssistantMessageView[] {
  const { id, runtimeSessionId, runtimeEntryId, role, text, createdAt, runtimeMessageId, attachments, imageIds } = message;
  if (message.toolName !== undefined || message.toolCallId !== undefined || (role !== 'user' && role !== 'assistant')) return [];
  const quote = messageQuote(sessionId, message.quote);
  return [{ id, runtimeSessionId, runtimeEntryId, role, text, createdAt, ...(runtimeMessageId && { runtimeMessageId }),
    ...(quote && quote.sourceRuntimeSessionId === runtimeSessionId && { quote }),
    ...(imageIds && { imageIds: imageIds.filter(id => /^[a-f0-9]{64}$/u.test(id)) }),
    ...(role === 'user' && attachments && checkSchema(MessageAttachmentsSchema, attachments) && { attachments }) }];
}

export function devicePage(page: AssistantSessionPageResponse): AssistantSessionPageResponse {
  const { assistantSessionId, runtimeSessionId, cursor, eventCursor, hasMore, nextBefore } = page;
  const toolExecutions = (page.toolExecutions ?? []).map(toolView).filter(tool => tool !== null);
  const visibleCalls = new Set(toolExecutions.map(tool => tool.toolCallId));
  function entryView(entry: AssistantRunTraceEntry): AssistantRunTraceEntry[] {
    const { kind, cursor } = entry;
    switch (kind) {
      case 'message': case 'user': return [{ kind, cursor, messageId: entry.messageId }];
      case 'tool': return visibleCalls.has(entry.toolCallId) ? [{ kind, cursor, toolCallId: entry.toolCallId }] : [];
      default: return [];
    }
  }
  return { assistantSessionId, runtimeSessionId, cursor, eventCursor, hasMore, nextBefore, toolExecutions,
    messages: page.messages.flatMap(message => messageView(assistantSessionId, message)),
    streamingMessages: (page.streamingMessages ?? []).map(({ runtimeSessionId, messageId, text, createdAt, commandId }) =>
      ({ runtimeSessionId, messageId, text, createdAt, commandId: commandId ?? null })),
    commandAnchors: (page.commandAnchors ?? []).map(({ commandId, runtimeEntryId }) => ({ commandId, runtimeEntryId })),
    runTraces: (page.runTraces ?? []).map(({ commandId, cursor, status, entries, startedAt, endedAt }) =>
      ({ commandId, cursor, status, startedAt, endedAt, entries: entries.flatMap(entryView), thinkingTruncated: false })),
  };
}
