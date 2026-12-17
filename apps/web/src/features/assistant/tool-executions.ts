import type {
  AssistantCommandAnchor,
  AssistantPublicEvent,
  AssistantRunTraceView,
  AssistantSessionPageResponse,
  AssistantToolExecutionDetail,
  AssistantToolExecutionView,
} from '@multivac/contracts';
import {
  assistantToolDisplayName,
  assistantToolInputSummary,
  assistantToolSummary,
  truncateAssistantThinkingTrace,
} from '@multivac/contracts';
import { getAssistantToolExecution } from '../../data/assistant-api.js';
import { AUTHORIZATION_OUTCOMES } from './tool-authorizations.js';
import type { VisibleAssistantMessage } from './streaming-messages';
import { isToolImageMessage } from './tool-image-timeline.js';
import { messageBelongsToCommand } from './message-executor.js';

/** 会话内的工具执行记录：摘要随快照/事件到达，明细按需补齐。 */
export interface ToolExecution {
  toolCallId: string;
  toolName: string;
  displayName: string;
  commandId: string | null;
  cursor: string;
  status: AssistantToolExecutionView['status'];
  summary: string;
  detail: string | null;
  isError: boolean;
  startedAt: string;
  endedAt: string | null;
  /** 无法获取单步起止时间（如子智能体只读过程）时为 true，不展示伪造耗时。 */
  durationUnknown?: boolean;
  detailState: 'absent' | 'loading' | 'ready' | 'error';
  inputText?: string;
  inputTruncated?: boolean;
  /** 目录外访问的授权（该调用最近一次请求）；没有请求授权时为 null。 */
  authorization: AssistantToolExecutionView['authorization'];
  /** 内部工具成功时公开的结果摘要与涉及的对象；其余调用没有。 */
  result?: AssistantToolExecutionView['result'];
  /** 最后一次更新本记录的事件位置；仅由事件更新的记录携带，快照回读不能用更早的投影覆盖它。 */
  eventCursor?: number;
}

export type ToolExecutionRecords = readonly ToolExecution[];
export type RunTrace = AssistantRunTraceView;
export type RunTraceRecords = readonly RunTrace[];
/** 轨迹面板能呈现的条目：思考、工具与正文位置；用户消息位置只用于划分轮次。 */
export type RenderableRunTraceEntry = Exclude<RunTrace['entries'][number], { kind: 'user' }>;

function cursorValue(cursor: string): number {
  const value = Number(cursor);
  return Number.isSafeInteger(value) ? value : 0;
}

function byCursor(left: ToolExecution, right: ToolExecution): number {
  return cursorValue(left.cursor) - cursorValue(right.cursor);
}

function withRecord(
  records: ToolExecutionRecords,
  record: ToolExecution,
): ToolExecution[] {
  const index = records.findIndex((candidate) => candidate.toolCallId === record.toolCallId);
  if (index < 0) return [...records, record].sort(byCursor);
  return records.map((candidate, position) => {
    if (position !== index) return candidate;
    // 摘要更新保留已拉取的明细，避免结束事件覆盖展开内容。
    return {
      ...candidate,
      ...record,
      ...(candidate.detailState === 'ready'
        ? {
            detailState: candidate.detailState,
            inputText: candidate.inputText,
            inputTruncated: candidate.inputTruncated,
          }
        : {}),
    };
  });
}

/** 事件已推进到快照水位之后的记录，比快照里的投影更新。 */
function newerThanSnapshot(record: ToolExecution, snapshotCursor: number): boolean {
  return record.eventCursor !== undefined && record.eventCursor > snapshotCursor;
}

/**
 * 会话快照重建记录集；重复读取同一水位时保持已有明细。
 * 快照可能在之后的事件（如授权请求）到达后才返回：事件位置晚于快照水位的记录保持事件给出的状态，
 * 快照中还没有的这类记录也保留。
 */
export function hydrateToolExecutions(
  current: ToolExecutionRecords,
  page: AssistantSessionPageResponse,
): ToolExecution[] {
  const snapshot = page.toolExecutions ?? [];
  const snapshotCursor = cursorValue(page.eventCursor);
  const previous = new Map(current.map((record) => [record.toolCallId, record]));
  const included = new Set(snapshot.map((view) => view.toolCallId));
  const later = current.filter((record) => !included.has(record.toolCallId) && newerThanSnapshot(record, snapshotCursor));
  return [...snapshot.map((view): ToolExecution => {
    const existing = previous.get(view.toolCallId);
    if (!existing) return { ...view, detailState: 'absent' as const };
    if (newerThanSnapshot(existing, snapshotCursor)) return existing;
    return {
      ...view,
      detailState: existing.detailState,
      ...(existing.detailState === 'ready'
        ? {
            inputText: existing.inputText,
            inputTruncated: existing.inputTruncated,
          }
        : {}),
    };
  }), ...later].sort(byCursor);
}

/**
 * 事件增量更新工具记录；终态记录忽略迟到的 updated 事件，未见过的 toolCallId 回退为进行中记录。
 *
 * 越界的文件工具在开始事件之后才请求授权：请求创建时记录转为“待授权”，批准后才转为执行中；
 * 未获批准（拒绝、取消、过期、失效）时工具没有执行，记录以失败结束，结束事件可能晚到或不再到达
 * （等待中服务重启），因此以离开待授权的时间收尾。与服务端工具记录的口径一致。
 */
export function applyToolExecutionEvent(
  current: ToolExecutionRecords,
  event: AssistantPublicEvent,
): ToolExecution[] {
  switch (event.type) {
    case 'assistant.tool.started':
      return withRecord(current, {
        toolCallId: event.data.toolCallId,
        toolName: event.data.toolName,
        displayName: assistantToolDisplayName(event.data.toolName),
        commandId: event.commandId,
        cursor: event.cursor,
        status: 'running',
        summary: assistantToolSummary(event.data.toolName, 'running'),
        detail: assistantToolInputSummary(event.data.toolName, event.data.inputText),
        isError: false,
        startedAt: event.occurredAt,
        endedAt: null,
        detailState: 'absent',
        authorization: null,
        eventCursor: cursorValue(event.cursor),
      });
    case 'assistant.tool.updated':
      // 增量事件不携带展示所需正文；记录已由 started 建立，保持原状态即可。
      return [...current];
    case 'assistant.tool.ended':
      return current.map((record) => {
        if (record.toolCallId !== event.data.toolCallId) return record;
        const authorization = record.authorization;
        if (authorization && authorization.status !== 'pending' && authorization.status !== 'approved') {
          // 未获批准的调用已按失败收尾；结束事件只补上真实的结束位置。
          return { ...record, endedAt: event.occurredAt, cursor: event.cursor, eventCursor: cursorValue(event.cursor) };
        }
        if (record.status !== 'running' && record.status !== 'awaiting_authorization') return record;
        const status = event.data.isError ? 'failed' as const : 'succeeded' as const;
        return {
          ...record,
          status,
          summary: assistantToolSummary(record.toolName, status),
          isError: event.data.isError,
          endedAt: event.occurredAt,
          cursor: event.cursor,
          eventCursor: cursorValue(event.cursor),
          ...(event.data.result ? { result: event.data.result } : {}),
        };
      });
    case 'assistant.authorization.requested':
    case 'assistant.authorization.resolved': {
      const request = event.data.request;
      return current.map((record) => {
        if (record.toolCallId !== request.toolCallId) return record;
        const authorization = { requestId: request.requestId, status: request.status, approval: request.approval,
          ...(request.review ? { review: request.review } : {}) };
        // 审核中的请求尚未交给人工，工具行保持执行中，不显示待授权。
        const reviewing = request.status === 'pending' && request.review?.state === 'reviewing';
        // 已结束的记录只更新授权信息（例如结束事件先到）。
        if (record.status === 'succeeded' || (record.status === 'failed' && request.status === 'pending')) {
          return { ...record, authorization, eventCursor: cursorValue(event.cursor) };
        }
        const status = request.status === 'pending'
          ? reviewing ? 'running' as const : 'awaiting_authorization' as const
          : request.status === 'approved' ? 'running' as const : 'failed' as const;
        return {
          ...record,
          authorization,
          status,
          summary: assistantToolSummary(record.toolName, status),
          isError: status === 'failed',
          endedAt: status === 'failed' ? record.endedAt ?? request.decidedAt : null,
          eventCursor: cursorValue(event.cursor),
        };
      });
    }
    default:
      return [...current];
  }
}

/**
 * 工具行的状态标签：待授权与授权结果优先于执行状态。
 * 只有批准（或无需授权）的调用才会出现“执行中 / 已完成 / 失败”。
 */
export function toolExecutionStateLabel(record: Pick<ToolExecution, 'status' | 'authorization'>): string {
  if (record.status === 'awaiting_authorization') return '待授权';
  const authorization = record.authorization;
  if (authorization?.status === 'pending' && authorization.review?.state === 'reviewing') return '审核中';
  if (authorization && authorization.status !== 'pending' && authorization.status !== 'approved') {
    return AUTHORIZATION_OUTCOMES[authorization.status].short;
  }
  if (record.status === 'running') return '执行中';
  return record.status === 'succeeded' ? '已完成' : '失败';
}

/** 本组工具中是否有调用正在等待授权。 */
export function awaitingAuthorization(records: ToolExecutionRecords): boolean {
  return records.some((record) => record.status === 'awaiting_authorization');
}

/** 移除指定命令的工具记录；发送未成功或被新命令替换时调用。 */
export function withoutCommand(
  records: ToolExecutionRecords,
  commandId: string,
): ToolExecution[] {
  return records.filter((record) => record.commandId !== commandId);
}

export async function loadToolExecutionDetail(
  sessionId: string,
  toolCallId: string,
): Promise<AssistantToolExecutionDetail> {
  return getAssistantToolExecution(sessionId, toolCallId);
}

export function applyToolExecutionDetail(
  records: ToolExecutionRecords,
  detail: AssistantToolExecutionDetail,
): ToolExecution[] {
  return records.map((record) => record.toolCallId === detail.toolCallId
    ? {
        ...record,
        ...detail,
        detailState: 'ready' as const,
      }
    : record);
}

export function markToolExecutionDetailState(
  records: ToolExecutionRecords,
  toolCallId: string,
  detailState: 'loading' | 'error',
): ToolExecution[] {
  return records.map((record) => record.toolCallId === toolCallId
    ? { ...record, detailState }
    : record);
}

export function hydrateRunTraces(page: AssistantSessionPageResponse): RunTrace[] {
  return [...(page.runTraces ?? [])].sort((left, right) => cursorValue(left.cursor) - cursorValue(right.cursor));
}

/** 合并分页轨迹时按命令身份与水位核对，刷新最新页不丢弃已加载的旧失败。 */
export function mergeRunTraces(current: RunTraceRecords, incoming: RunTraceRecords): RunTrace[] {
  const traces = new Map(current.map((trace) => [trace.commandId, trace]));
  for (const trace of incoming) {
    const existing = traces.get(trace.commandId);
    if (existing && (cursorValue(existing.cursor) > cursorValue(trace.cursor) ||
        (existing.status !== 'running' && trace.status === 'running'))) continue;
    traces.set(trace.commandId, trace);
  }
  return [...traces.values()].sort((left, right) => cursorValue(left.cursor) - cursorValue(right.cursor));
}

function runStatus(event: AssistantPublicEvent): RunTrace['status'] | null {
  if (event.type === 'assistant.command.reconciled') {
    // 命令终结而运行没有终态事件（等待授权时服务重启等）：交给下面按已有轨迹收尾。
    if (event.data.status !== 'terminal' || event.data.terminalOutcome === 'accepted') return null;
    return event.data.terminalOutcome === 'succeeded'
      ? 'succeeded'
      : event.data.terminalOutcome === 'cancelled' ? 'cancelled' : 'failed';
  }
  if (event.type === 'assistant.run.succeeded') return 'succeeded';
  if (event.type === 'assistant.run.failed') return 'failed';
  if (event.type === 'assistant.run.cancelled') return 'cancelled';
  return (event.type === 'assistant.command.handed_to_pi' && event.data.dispatchMode === 'prompt') ||
    event.type === 'assistant.run.processing' || event.type === 'assistant.thinking.delta' ||
    event.type === 'assistant.tool.started' || event.type === 'assistant.message.delta'
    ? 'running'
    : null;
}

export function applyRunTraceEvent(
  current: RunTraceRecords,
  event: AssistantPublicEvent,
): RunTrace[] {
  if (event.type === 'assistant.message.changed') return withUserMessageEntry(current, event);
  const status = runStatus(event);
  if (!status || !event.commandId) return [...current];
  const existing = current.find((trace) => trace.commandId === event.commandId);
  if (existing && (cursorValue(event.cursor) <= cursorValue(existing.cursor) ||
      existing.status !== 'running')) return [...current];
  // 对账只结束仍在运行的轨迹，不新建轨迹，也不改写运行终态事件已给出的结果。
  if (event.type === 'assistant.command.reconciled' && existing?.status !== 'running') return [...current];
  const trace: RunTrace = existing ?? {
    commandId: event.commandId,
    cursor: event.cursor,
    status: 'running',
    entries: [],
    thinkingTruncated: false,
    startedAt: event.occurredAt,
    endedAt: null,
  };
  const entries = trace.entries.map((entry) => ({ ...entry }));
  let thinkingText = entries.flatMap((entry) => entry.kind === 'thinking' ? [entry.text] : []).join('');
  let thinkingTruncated = trace.thinkingTruncated;
  if (event.type === 'assistant.thinking.delta') {
    const thinking = truncateAssistantThinkingTrace(thinkingText + event.data.delta);
    const appended = thinking.text.slice(thinkingText.length);
    const truncated = event.data.deltaTruncated || thinking.truncated;
    const previous = entries.at(-1);
    if (appended) {
      if (previous?.kind === 'thinking') {
        previous.cursor = event.cursor;
        previous.text += appended;
        previous.truncated = previous.truncated || truncated;
      } else {
        entries.push({ kind: 'thinking', cursor: event.cursor, text: appended, truncated });
      }
    } else if (truncated && previous?.kind === 'thinking') {
      previous.truncated = true;
    }
    thinkingTruncated = thinkingTruncated || truncated;
  } else if (event.type === 'assistant.tool.started' && !entries.some((entry) =>
    entry.kind === 'tool' && entry.toolCallId === event.data.toolCallId)) {
    entries.push({ kind: 'tool', cursor: event.cursor, toolCallId: event.data.toolCallId });
  } else if (event.type === 'assistant.message.delta' && !entries.some((entry) =>
    entry.kind === 'message' && entry.messageId === event.data.messageId)) {
    // 只记录正文开始输出的位置，正文本身由消息流呈现。
    entries.push({ kind: 'message', cursor: event.cursor, messageId: event.data.messageId });
  }
  const next: RunTrace = {
    ...trace,
    cursor: event.cursor,
    status,
    entries,
    thinkingTruncated,
    // 对账时间不是运行的结束时间：中断的轨迹不给出用时，摘要显示“已结束”。
    endedAt: status === 'running' || event.type === 'assistant.command.reconciled' ? null : event.occurredAt,
  };
  delete next.error;
  const error = status === 'failed'
    ? event.type === 'assistant.run.failed' ? event.data.error
      : event.type === 'assistant.command.reconciled' ? event.data.error : undefined
    : undefined;
  if (error) next.error = error;
  return [...current.filter((candidate) => candidate.commandId !== event.commandId), next]
    .sort((left, right) => cursorValue(left.cursor) - cursorValue(right.cursor));
}

/** 用户消息进入运行中轨迹的位置；与服务端投影一致，开始与结束两条事件只记先到的一条。 */
function withUserMessageEntry(
  current: RunTraceRecords,
  event: Extract<AssistantPublicEvent, { type: 'assistant.message.changed' }>,
): RunTrace[] {
  const existing = current.find((trace) => trace.commandId === event.commandId);
  if (event.data.role !== 'user' || !existing || existing.status !== 'running' ||
      cursorValue(event.cursor) <= cursorValue(existing.cursor)) return [...current];
  const recorded = existing.entries.some((entry) => entry.kind === 'user' && entry.messageId === event.data.messageId);
  const next: RunTrace = {
    ...existing,
    cursor: event.cursor,
    entries: recorded ? existing.entries
      : [...existing.entries, { kind: 'user', cursor: event.cursor, messageId: event.data.messageId }],
  };
  return current.map((trace) => trace === existing ? next : trace);
}

/**
 * 轨迹面板实际可渲染的条目：轨迹条目在前，未被轨迹收录的工具记录补在其后。
 * 轨迹与工具记录由服务端分别截取最近窗口，缺少对应记录的工具条目无法渲染，直接剔除。
 * 用户消息位置只用于划分轮次，由消息本身呈现，不进入轨迹面板。
 */
export function renderableRunTraceEntries(
  trace: RunTrace | undefined,
  records: ToolExecutionRecords,
): RenderableRunTraceEntry[] {
  const recordIds = new Set(records.map((record) => record.toolCallId));
  const traceEntries = (trace?.entries ?? []).filter((entry): entry is RenderableRunTraceEntry =>
    entry.kind !== 'user' && (entry.kind !== 'tool' || recordIds.has(entry.toolCallId)));
  const representedTools = new Set(
    traceEntries.flatMap((entry) => entry.kind === 'tool' ? [entry.toolCallId] : []),
  );
  return [
    ...traceEntries,
    ...records.filter((record) => !representedTools.has(record.toolCallId)).map((record) => ({
      kind: 'tool' as const,
      cursor: record.cursor,
      toolCallId: record.toolCallId,
    })),
  ];
}

/** 时间线条目：历史正文、在途正文或工具执行记录。 */
export type AssistantTimelineItem =
  | { kind: 'message'; key: string; message: VisibleAssistantMessage }
  | { kind: 'tool'; key: string; tool: ToolExecution };

export type AssistantGroupedTimelineItem =
  | Extract<AssistantTimelineItem, { kind: 'message' }>
  | {
      kind: 'trace';
      key: string;
      commandId: string | null;
      tools: ToolExecution[];
      trace?: RunTrace;
      /** 本轮最终回复之前的助手正文：作为过程说明收进轨迹，不单独成为回复。 */
      notes?: VisibleAssistantMessage[];
      /** 只含图片来源，原消息身份用于阅读定位。 */
      images?: VisibleAssistantMessage[];
      /** 本轮是否已有最终回复显示在轨迹之后；未按轮次整理时为 undefined。 */
      replyFollows?: boolean;
      /** 无法证明属于哪条历史消息的失败记录单独展示，不附着到最新轮次。 */
      unanchored?: boolean;
      /** 运行中交付了新的用户消息，本段已让位给其后的一段；授权与确认卡跟随最后一段。 */
      superseded?: boolean;
    };

/** 将同一命令的相邻工具调用折叠为一组；正文会自然切断分组。 */
export function groupAssistantTimeline(
  items: readonly AssistantTimelineItem[],
  traces: RunTraceRecords = [],
  commandAnchors: readonly AssistantCommandAnchor[] = [],
): AssistantGroupedTimelineItem[] {
  const grouped: AssistantGroupedTimelineItem[] = [];
  for (const item of items) {
    if (item.kind === 'message') {
      grouped.push(item);
      continue;
    }

    const previous = grouped.at(-1);
    if (previous?.kind === 'trace' && previous.commandId === item.tool.commandId) {
      previous.tools.push(item.tool);
      continue;
    }
    grouped.push({
      kind: 'trace',
      key: `tools:${item.tool.commandId ?? 'unowned'}:${item.tool.toolCallId}`,
      commandId: item.tool.commandId,
      tools: [item.tool],
    });
  }

  const tracesByCommand = new Map(traces.map((trace) => [trace.commandId, trace]));
  const represented = new Set<string>();
  for (const item of grouped) {
    if (item.kind !== 'trace' || !item.commandId) continue;
    const trace = tracesByCommand.get(item.commandId);
    if (!trace || represented.has(item.commandId)) continue;
    item.trace = trace;
    represented.add(item.commandId);
  }

  const anchorByCommand = new Map(commandAnchors.map((anchor) => [anchor.commandId, anchor.runtimeEntryId]));
  for (const trace of traces) {
    if (anchorByCommand.has(trace.commandId)) continue;
    const explicit = items.find(item => item.kind === 'message' && item.message.commandId === trace.commandId);
    if (explicit?.kind === 'message') {
      anchorByCommand.set(trace.commandId, explicit.message.runtimeEntryId);
      continue;
    }
    // 旧中断可能没有回执锚点；唯一的正文身份仍能定位原轮次，重复身份不用于猜测。
    for (const marker of trace.entries) {
      if (marker.kind !== 'message') continue;
      const matches = items.filter(item => item.kind === 'message' && item.message.role === 'assistant' &&
        item.message.runtimeMessageId === marker.messageId && (!item.message.commandId || item.message.commandId === trace.commandId));
      if (matches.length === 1 && matches[0]?.kind === 'message') {
        anchorByCommand.set(trace.commandId, matches[0].message.runtimeEntryId);
        break;
      }
    }
  }
  for (const trace of traces) {
    if (represented.has(trace.commandId)) continue;
    const anchor = anchorByCommand.get(trace.commandId);
    const entry = {
      kind: 'trace' as const,
      key: `trace:${trace.commandId}`,
      commandId: trace.commandId,
      tools: [],
      trace,
    };
    // 只找助手正文：本地回显同样带命令身份，但轨迹应在它之后。
    const streamingReplyIndex = grouped.findIndex((item) =>
      item.kind === 'message' && item.message.role === 'assistant' && item.message.commandId === trace.commandId);
    if (streamingReplyIndex >= 0) {
      grouped.splice(streamingReplyIndex, 0, entry);
      continue;
    }
    if (!anchor) {
      if (trace.status === 'running' || trace.status === 'failed') grouped.push(entry);
      continue;
    }
    const index = grouped.findIndex((item) =>
      item.kind === 'message' && item.message.runtimeEntryId === anchor);
    const owner = grouped[index];
    if (owner?.kind === 'message') grouped.splice(owner.message.role === 'user' ? index + 1 : index, 0, entry);
  }

  // 只有思考的轨迹可能先按时间插入到流式回复之后；命令身份可用时将其移回回复之前。
  // 带工具的轨迹排在同命令正文之后，说明正文先于工具调用，由按轮整理收进轨迹。
  for (let index = 0; index < grouped.length; index += 1) {
    const item = grouped[index];
    if (item?.kind !== 'trace' || !item.commandId || item.tools.length > 0) continue;
    const replyIndex = grouped.findIndex((candidate) => candidate.kind === 'message' &&
      candidate.message.role === 'assistant' && candidate.message.commandId === item.commandId);
    if (replyIndex < 0 || index < replyIndex) continue;
    grouped.splice(index, 1);
    grouped.splice(replyIndex, 0, item);
  }
  // 原记录没有任何可验证的归属时保留为独立历史记录；不随新提问追加到对话末尾，
  // 也不参加按轮折叠，避免把下一轮的回复误收进旧失败的过程说明。
  const detached = new Map<string, Extract<AssistantGroupedTimelineItem, { kind: 'trace' }>>();
  const positioned = grouped.filter(item => {
    if (item.kind !== 'trace' || !item.commandId || anchorByCommand.has(item.commandId)) return true;
    const trace = tracesByCommand.get(item.commandId);
    if (trace?.status !== 'failed') return true;
    const previous = detached.get(item.commandId);
    detached.set(item.commandId, { ...item, key: `unanchored:${item.commandId}`, trace, unanchored: true, replyFollows: false,
      tools: [...(previous?.tools ?? []), ...item.tools],
    });
    return false;
  });
  const imageOrder = new Map<VisibleAssistantMessage, number>();
  const withToolImages = attachToolImages(positioned, imageOrder);
  return [...detached.values(), ...placeFailedTraces(foldTurns(withToolImages, commandAnchors, imageOrder), anchorByCommand)];
}

/** 失败属于本轮输出的收尾，按明确身份放在最后一条所属正文之后，不跟随全局最新回复。 */
function placeFailedTraces(
  items: readonly AssistantGroupedTimelineItem[],
  anchors: ReadonlyMap<string, string>,
): AssistantGroupedTimelineItem[] {
  const result = [...items];
  for (const item of items) {
    if (item.kind !== 'trace' || item.trace?.status !== 'failed' || !item.commandId) continue;
    const messageIds = new Set(item.trace.entries.flatMap(entry => entry.kind === 'message' ? [entry.messageId] : []));
    const anchor = anchors.get(item.commandId);
    const anchorIndex = anchor ? result.findIndex(value =>
      value.kind === 'message' ? value.message.runtimeEntryId === anchor
        : value.commandId === item.commandId && Boolean(value.notes?.some(note => note.runtimeEntryId === anchor))) : -1;
    const nextUserIndex = anchorIndex < 0 ? -1 : result.findIndex((value, index) =>
      index > anchorIndex && value.kind === 'message' && value.message.role === 'user');
    const lastReplyIndex = result.findLastIndex((value, index) => {
      if (value.kind !== 'message' || value.message.role !== 'assistant') return false;
      const message = value.message;
      if (message.commandId) return message.commandId === item.commandId;
      // 历史正文没有 commandId 时，锚点限定所在轮次，避免相同正文 ID 串到后续提问。
      if (nextUserIndex >= 0 && index >= nextUserIndex) return false;
      return Boolean(anchor && message.runtimeEntryId === anchor) || Boolean(message.runtimeMessageId && messageIds.has(message.runtimeMessageId));
    });
    if (lastReplyIndex < 0) continue;
    const index = result.indexOf(item);
    result.splice(index, 1);
    result.splice(lastReplyIndex + (index > lastReplyIndex ? 1 : 0), 0, { ...item, replyFollows: false });
  }
  return result;
}

type TraceItem = Extract<AssistantGroupedTimelineItem, { kind: 'trace' }>;

/** 原工具调用可跨运行中交付的用户消息，按调用 ID 放回实际开始的那一段。 */
function attachToolImages(items: readonly AssistantGroupedTimelineItem[], imageOrder: Map<VisibleAssistantMessage, number>) {
  const byCallId = new Map<string, TraceItem>();
  for (const item of items) {
    if (item.kind !== 'trace') continue;
    for (const entry of item.trace?.entries ?? []) {
      if (entry.kind === 'tool' && !byCallId.has(entry.toolCallId)) byCallId.set(entry.toolCallId, item);
    }
    for (const tool of item.tools) byCallId.set(tool.toolCallId, item);
  }
  return items.filter((item, index) => {
    if (item.kind !== 'message' || !isToolImageMessage(item.message)) return true;
    const { message } = item;
    imageOrder.set(message, index);
    const owner = message.toolCallId ? byCallId.get(message.toolCallId) : undefined;
    if (!owner) return true;
    (owner.images ??= []).push(message);
    return false;
  });
}

/**
 * 按轮次整理：一条用户消息之后到下一条用户消息之前为一轮。
 *
 * Pi 每次调用工具后都会重新生成一条助手消息，一轮里可能有多段正文。其后还调用了工具的
 * 正文是过程说明，收进轨迹；之后不再调用工具的正文才是这一轮的回复。本轮所有工具与思考
 * 合并为一个轨迹，放在回复之前。运行中正在输出的正文先作为回复，其后一旦调用工具就收进
 * 轨迹。窗口从一轮中间开始时，只按轨迹中的明确身份归类，不凭列表位置猜测。
 */
function foldTurns(
  items: readonly AssistantGroupedTimelineItem[],
  anchors: readonly AssistantCommandAnchor[],
  imageOrder: ReadonlyMap<VisibleAssistantMessage, number>,
): AssistantGroupedTimelineItem[] {
  const result: AssistantGroupedTimelineItem[] = [];
  let turn: AssistantGroupedTimelineItem[] = [];
  let hasUser = false;
  const flush = () => {
    result.push(...foldTurn(turn, hasUser, anchors, imageOrder));
    turn = [];
  };
  for (const item of items) {
    if (item.kind === 'message' && item.message.role === 'user') {
      flush();
      result.push(item);
      hasUser = true;
    } else {
      turn.push(item);
    }
  }
  flush();
  return result;
}

function foldTurn(
  items: readonly AssistantGroupedTimelineItem[],
  hasUser: boolean,
  anchors: readonly AssistantCommandAnchor[],
  imageOrder: ReadonlyMap<VisibleAssistantMessage, number>,
): AssistantGroupedTimelineItem[] {
  // 工具摘要和轨迹分别分页；摘要已离开窗口时，轨迹仍保存真实的工具开始位置。
  const owner = items.findLast((item): item is TraceItem => item.kind === 'trace' &&
    (item.tools.length > 0 || Boolean(item.trace?.entries.some(entry => entry.kind === 'tool'))));
  if (!owner) return [...items];
  const owns = (item: TraceItem) => item.commandId === owner.commandId;

  // 历史恢复会把工具整组放到命令锚点之前；DOM 位置不再代表正文与工具的真实先后。
  // 优先用轨迹中的正文开始水位判断，缺少位置记录的旧历史才退回列表顺序。
  const traces = items.filter((item): item is TraceItem => item.kind === 'trace' && owns(item));
  const messageCursors = new Map(traces.flatMap((item) => item.trace?.entries.flatMap((entry) =>
    entry.kind === 'message' ? [[entry.messageId, cursorValue(entry.cursor)] as const] : []) ?? []));
  // 工具摘要水位会随结束、取消等状态更新；判断先后必须取固定的开始位置。
  const toolCursors = traces.flatMap((item) => item.trace?.entries.flatMap((entry) =>
    entry.kind === 'tool' ? [cursorValue(entry.cursor)] : []) ?? []);
  const lastToolCursor = Math.max(...(toolCursors.length ? toolCursors
    : traces.flatMap((item) => item.tools.map((tool) => cursorValue(tool.cursor)))));
  const trace = traces.find((item) => item.trace)?.trace;
  const records = traces.flatMap((item) => item.tools);
  const finalIndex = items.findLastIndex(item => item.kind === 'message' && !isToolImageMessage(item.message));
  const finalItem = items[finalIndex];
  const finalMatches = Boolean(owner.commandId && finalItem?.kind === 'message' &&
    messageBelongsToCommand(finalItem.message, owner.commandId, trace, anchors));
  const singleCommand = items.every(item => item.kind !== 'trace' || owns(item));
  const images = new Set<AssistantGroupedTimelineItem>();
  const notes = new Set<AssistantGroupedTimelineItem>();
  let toolsAfter = false;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.kind === 'trace') toolsAfter ||= owns(item) && item.tools.length > 0;
    else {
      if (isToolImageMessage(item.message)) {
        // 旧投影缺调用 ID 时，用消息身份，或用有锚点的完整轮次与实际工具记录确认归属。
        const message = item.message;
        if (!message.toolCallId && owner.commandId &&
            (messageBelongsToCommand(message, owner.commandId, trace, anchors) ||
             !message.commandId && hasUser && singleCommand && finalMatches && index < finalIndex &&
             records.some(tool => tool.toolName === message.toolName && tool.startedAt <= message.createdAt))) images.add(item);
        continue;
      }
      const cursor = item.message.runtimeMessageId ? messageCursors.get(item.message.runtimeMessageId) : undefined;
      if (cursor !== undefined ? cursor < lastToolCursor : hasUser && toolsAfter) notes.add(item);
    }
  }
  const imageMessages = [...traces.flatMap(item => item.images ?? []),
    ...[...images].flatMap(item => item.kind === 'message' ? [item.message] : [])];
  if (notes.size === 0 && imageMessages.length === 0) return [...items];
  imageMessages.sort((left, right) => imageOrder.get(left)! - imageOrder.get(right)!);

  const others = items.filter((item) => item.kind === 'trace' && !owns(item));
  const replies = items.filter((item) => item.kind === 'message' && !notes.has(item) && !images.has(item));
  const noteMessages = [...notes].flatMap((item) => item.kind === 'message' ? [item.message] : []).reverse();
  // 键只取决于命令：正文从回复变为过程说明、工具陆续出现时轨迹不会重新挂载。
  const merged: TraceItem = {
    kind: 'trace',
    key: owner.commandId ? `run:${owner.commandId}` : owner.key,
    commandId: owner.commandId,
    tools: records,
    ...(trace ? { trace } : {}),
    notes: noteMessages,
    ...(imageMessages.length ? { images: imageMessages } : {}),
    replyFollows: replies.some(item => item.kind === 'message' && !isToolImageMessage(item.message)),
  };
  if (!hasUser) {
    // 分页前缀可能混有无法确定归属的回复，原位保留，仅合并身份明确的轨迹与过程说明。
    let inserted = false;
    return items.flatMap(item => {
      if (!notes.has(item) && !images.has(item) && !(item.kind === 'trace' && owns(item))) return [item];
      if (inserted) return [];
      inserted = true;
      return [merged];
    });
  }
  return [...others, merged, ...replies];
}

/** 轨迹面板的条目：思考、工具与过程说明。 */
export type RunTraceDisplayEntry =
  | Exclude<RenderableRunTraceEntry, { kind: 'message' }>
  | { kind: 'note'; message: VisibleAssistantMessage };

/**
 * 把过程说明放回轨迹：优先按服务端记录的正文开始位置（message 条目）就位；
 * 其余条目中的正文位置标记（如最终回复）不展示。没有位置记录的过程说明按时间
 * 排在它之后开始的第一个工具之前，之后没有工具的排在末尾。
 */
export function interleaveRunTraceNotes(
  entries: readonly RenderableRunTraceEntry[],
  notes: readonly VisibleAssistantMessage[],
  records: ToolExecutionRecords,
): RunTraceDisplayEntry[] {
  const byMessageId = new Map(notes.flatMap((note) => note.runtimeMessageId ? [[note.runtimeMessageId, note] as const] : []));
  const placed = new Set<VisibleAssistantMessage>();
  const positioned = entries.flatMap((entry): RunTraceDisplayEntry[] => {
    if (entry.kind !== 'message') return [entry];
    const note = byMessageId.get(entry.messageId);
    if (!note || placed.has(note)) return [];
    placed.add(note);
    return [{ kind: 'note' as const, message: note }];
  });

  const startedAt = new Map(records.map((record) => [record.toolCallId, record.startedAt]));
  const pending = notes.filter((note) => !placed.has(note))
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const result: RunTraceDisplayEntry[] = [];
  for (const entry of positioned) {
    const toolStartedAt = entry.kind === 'tool' ? startedAt.get(entry.toolCallId) : undefined;
    while (toolStartedAt !== undefined && pending.length > 0 && pending[0]!.createdAt <= toolStartedAt) {
      result.push({ kind: 'note', message: pending.shift()! });
    }
    result.push(entry);
  }
  return [...result, ...pending.map((message) => ({ kind: 'note' as const, message }))];
}

/**
 * 会话按服务端时间线合并为一条时间线。
 *
 * 正文顺序以 Pi 历史顺序为准（不比较跨进程时钟）。工具记录只展示属于当前已加载
 * Turn 的部分：有命令锚点时插到该 Turn 的回复之前；锚点尚未落库（在途 Turn）时
 * 按开始时间插入。所属 Turn 不在窗口内的历史记录直接跳过，避免堆在会话顶部或末尾。
 */
export function mergeAssistantTimeline(
  messages: readonly VisibleAssistantMessage[],
  tools: ToolExecutionRecords,
  commandAnchors: readonly AssistantCommandAnchor[] = [],
  runningCommands: ReadonlySet<string> = new Set(),
  traces: RunTraceRecords = [],
): AssistantTimelineItem[] {
  const items: AssistantTimelineItem[] = messages.map((message) => ({
    kind: 'message' as const,
    key: message.createdAt,
    message,
  }));
  const ownerIndexByCommand = new Map<string, number>();
  for (const anchor of commandAnchors) {
    const index = messages.findIndex((message) => message.runtimeEntryId === anchor.runtimeEntryId);
    // 没有产生回复就结束的命令锚在自己的用户消息上：记录放在该消息之后，仍属于这一轮。
    if (index >= 0) ownerIndexByCommand.set(anchor.commandId, messages[index]!.role === 'user' ? index + 1 : index);
  }
  const anchoredCommands = new Set(commandAnchors.map((anchor) => anchor.commandId));
  // 取消或中断可能没有命令锚点；正文位置标记仍能把工具放回所属轮次，避免依赖跨进程时钟。
  for (const trace of traces) {
    if (anchoredCommands.has(trace.commandId) || runningCommands.has(trace.commandId)) continue;
    const messageIds = new Set(trace.entries.flatMap((entry) => entry.kind === 'message' ? [entry.messageId] : []));
    const index = messages.findIndex((message) => message.role === 'assistant' &&
      message.runtimeMessageId !== undefined && messageIds.has(message.runtimeMessageId));
    if (index >= 0) ownerIndexByCommand.set(trace.commandId, index);
  }
  const latestUserIndex = messages.findLastIndex((message) => message.role === 'user');

  // 先算出每条记录的插入位置，再从后往前统一插入；否则前面的插入会移动后面锚点的下标。
  const placements: { position: number; sequence: number; tool: ToolExecution }[] = [];
  for (const [sequence, tool] of tools.entries()) {
    // 命令已有锚点但所属 Turn 不在窗口内：该记录属于更早的 Turn，等分页加载后再显示。
    if (tool.commandId !== null && anchoredCommands.has(tool.commandId) &&
        !ownerIndexByCommand.has(tool.commandId)) continue;
    const owner = tool.commandId === null ? undefined : ownerIndexByCommand.get(tool.commandId);
    // 运行中的命令属于最新一轮：排在最后一条用户消息之后，按事件顺序插入；
    // 已结束但没有锚点的旧命令（如被重启中断）仍按时间放回原处。
    const position = owner ?? (tool.commandId !== null && runningCommands.has(tool.commandId)
      ? inFlightIndex(messages, tool, latestUserIndex + 1)
      : insertionIndex(messages, tool.startedAt));
    placements.push({ position, sequence, tool });
  }
  // 同一位置按 sequence 降序插入，先插入的记录最终排在组内靠后，保持原有顺序。
  placements.sort((left, right) =>
    right.position - left.position || right.sequence - left.sequence);
  for (const placement of placements) {
    items.splice(placement.position, 0, { kind: 'tool', key: placement.tool.startedAt, tool: placement.tool });
  }
  return items;
}

/**
 * 在途工具记录的位置：从 low 起，排在第一条晚于该工具的正文之前。流式正文与工具记录
 * 共用事件水位，按水位比较（同一毫秒内的先后也能分清）；已回读的正文按时间比较。
 */
function inFlightIndex(messages: readonly VisibleAssistantMessage[], tool: ToolExecution, low: number): number {
  const toolCursor = cursorValue(tool.cursor);
  for (let index = low; index < messages.length; index += 1) {
    const message = messages[index]!;
    const earlier = message.role === 'assistant' && message.streamCursor !== undefined
      ? message.streamCursor < toolCursor
      : message.createdAt <= tool.startedAt;
    if (!earlier) return index;
  }
  return messages.length;
}

/** 找到工具记录应插入的正文位置：第一条开始时间晚于该工具的正文之前。 */
function insertionIndex(messages: readonly VisibleAssistantMessage[], startedAt: string): number {
  let low = 0;
  let high = messages.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (messages[middle]!.createdAt <= startedAt) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * 会话时间线：正文、工具记录与运行轨迹合并后按轮整理。
 *
 * 运行中交付的用户消息（立即调整 / 完成后继续）把同一次运行切成多段，每段归属于开启它的用户消息：
 * 交付之前的思考与工具留在原消息之下，之后的排在新消息之下。各段先以独立身份参与合并与按轮整理，
 * 整理完成后再还原为原命令。
 */
export function buildAssistantTimeline(
  messages: readonly VisibleAssistantMessage[],
  tools: ToolExecutionRecords,
  commandAnchors: readonly AssistantCommandAnchor[],
  traces: RunTraceRecords,
  hasMoreHistory = true,
): AssistantGroupedTimelineItem[] {
  // 完整历史里没有中断轮次的原消息时，保留独立的失败轨迹和授权结果。
  // 尚可翻页时继续等原消息，避免提前把历史记录放在别的轮次旁。
  let anchors = commandAnchors;
  if (!hasMoreHistory) {
    const interrupted = new Set(traces.filter(trace => trace.error?.code === 'COMMAND_INTERRUPTED').map(trace => trace.commandId));
    const visibleEntries = new Set(messages.map(message => message.runtimeEntryId));
    anchors = anchors.filter(anchor => !interrupted.has(anchor.commandId) || visibleEntries.has(anchor.runtimeEntryId));
  }
  const split = splitSteeredRuns(messages, tools, anchors, traces);
  const running = new Set(split.traces.flatMap((trace) => trace.status === 'running' ? [trace.commandId] : []));
  const grouped = groupAssistantTimeline(
    mergeAssistantTimeline(split.messages, split.tools, split.anchors, running, split.traces),
    split.traces,
    split.anchors,
  );
  if (split.segments.size === 0) return grouped;

  const originalTools = new Map(tools.map((record) => [record.toolCallId, record]));
  const originalMessages = new Map(messages.map((message) => [message.id, message]));
  const restoreMessage = (message: VisibleAssistantMessage) => originalMessages.get(message.id) ?? message;
  return grouped.map((item) => {
    if (item.kind === 'message') return { ...item, message: restoreMessage(item.message) };
    const segment = item.commandId ? split.segments.get(item.commandId) : undefined;
    if (!segment) return item;
    return {
      ...item,
      commandId: segment.commandId,
      tools: item.tools.map((record) => originalTools.get(record.toolCallId) ?? record),
      ...(item.trace ? { trace: { ...item.trace, commandId: segment.commandId } } : {}),
      ...(item.notes ? { notes: item.notes.map(restoreMessage) } : {}),
      ...(item.images ? { images: item.images.map(restoreMessage) } : {}),
      ...(segment.superseded ? { superseded: true } : {}),
    };
  });
}

interface SteeredRunSegment {
  /** 段所属的原命令。 */
  commandId: string;
  /** 之后还有交付的用户消息开启的段。 */
  superseded: boolean;
}

/**
 * 按轨迹中的用户消息位置切分运行：首条是发起本轮的消息，其后在当前窗口中找到的每条消息开启一段。
 * 首段沿用命令身份（运行中切分时已有的轨迹不重新挂载），其后各段以“命令@消息”为身份；
 * 思考、工具与正文按事件水位归段，缺少水位的工具记录按开始时间比较。
 */
function splitSteeredRuns(
  messages: readonly VisibleAssistantMessage[],
  tools: ToolExecutionRecords,
  commandAnchors: readonly AssistantCommandAnchor[],
  traces: RunTraceRecords,
) {
  const segments = new Map<string, SteeredRunSegment>();
  // 只替换被切分命令的锚点；其余命令的锚点原样保留（同一命令可能有多条锚点）。
  const segmentAnchors: AssistantCommandAnchor[] = [];
  const toolSegments = new Map<string, string>();
  const messageSegments = new Map<string, string>();
  const segmentedTraces: RunTrace[] = [];
  const userMessage = (messageId: string) => messages.find((message) =>
    message.role === 'user' && message.streamCursor === undefined && message.runtimeMessageId === messageId);

  for (const trace of traces) {
    const [opening, ...delivered] = trace.entries.filter((entry) => entry.kind === 'user');
    const boundaries = delivered.flatMap((entry) => {
      const message = userMessage(entry.messageId);
      return message ? [{ cursor: cursorValue(entry.cursor), message }] : [];
    });
    if (boundaries.length === 0) {
      segmentedTraces.push(trace);
      continue;
    }

    const segmentIds = [trace.commandId, ...boundaries.map(({ message }) => `${trace.commandId}@${message.runtimeEntryId}`)];
    const segmentAt = (cursor: number) => boundaries.filter((boundary) => boundary.cursor <= cursor).length;
    const segmentAtTime = (time: string) => boundaries.filter((boundary) => boundary.message.createdAt <= time).length;
    const markers = new Map(trace.entries.flatMap((entry) =>
      entry.kind === 'tool' ? [[entry.toolCallId, cursorValue(entry.cursor)] as const] : []));
    const messageMarkers = new Map(trace.entries.flatMap((entry) =>
      entry.kind === 'message' ? [[entry.messageId, cursorValue(entry.cursor)] as const] : []));
    const segmentTools = segmentIds.map(() => 0);
    for (const record of tools) {
      if (record.commandId !== trace.commandId) continue;
      const cursor = markers.get(record.toolCallId);
      const index = cursor === undefined ? segmentAtTime(record.startedAt) : segmentAt(cursor);
      segmentTools[index]! += 1;
      toolSegments.set(record.toolCallId, segmentIds[index]!);
    }
    for (const [position, message] of messages.entries()) {
      if (message.role !== 'assistant' || message.commandId !== trace.commandId) continue;
      const cursor = message.runtimeMessageId ? messageMarkers.get(message.runtimeMessageId) : undefined;
      // 没有正文位置记录时按列表位置：排在哪条交付的消息之后，就属于哪一段。
      const index = cursor !== undefined ? segmentAt(cursor)
        : boundaries.filter(({ message: boundary }) => messages.indexOf(boundary) < position).length;
      messageSegments.set(message.id, segmentIds[index]!);
    }

    // 发起本轮的消息不在窗口内时，首段属于更早的一轮：使用窗口外的锚点，等分页加载后再显示。
    const openingMessage = opening ? userMessage(opening.messageId) : undefined;
    segmentAnchors.push({ commandId: trace.commandId, runtimeEntryId: openingMessage?.runtimeEntryId ?? `outside:${trace.commandId}` });
    for (const [index, segmentId] of segmentIds.entries()) {
      const last = index === segmentIds.length - 1;
      const entries = trace.entries.filter((entry) =>
        entry.kind !== 'user' && segmentAt(cursorValue(entry.cursor)) === index);
      // 让位的一段没有思考或工具时不单独成段（例如只有回复正文）。
      if (!last && segmentTools[index] === 0 && !entries.some((entry) => entry.kind !== 'message')) continue;
      const start = index === 0 ? null : boundaries[index - 1]!;
      const end = last ? null : boundaries[index]!;
      const segment: RunTrace = {
        ...trace,
        commandId: segmentId,
        cursor: end ? String(end.cursor) : trace.cursor,
        entries,
        thinkingTruncated: entries.some((entry) => entry.kind === 'thinking' && entry.truncated),
        ...(start ? { startedAt: start.message.createdAt } : {}),
        // 让位的一段在下一条消息交付时结束；运行的终态与失败原因属于最后一段。
        ...(end ? { status: 'succeeded' as const, endedAt: end.message.createdAt } : {}),
      };
      if (end) delete segment.error;
      segmentedTraces.push(segment);
      segments.set(segmentId, { commandId: trace.commandId, superseded: !last });
      if (start) segmentAnchors.push({ commandId: segmentId, runtimeEntryId: start.message.runtimeEntryId });
    }
  }

  const splitCommands = new Set([...segments.values()].map((segment) => segment.commandId));
  return {
    segments,
    traces: segmentedTraces,
    anchors: segmentAnchors.length === 0 ? commandAnchors
      : [...commandAnchors.filter((anchor) => !splitCommands.has(anchor.commandId)), ...segmentAnchors],
    tools: toolSegments.size === 0 ? tools : tools.map((record) => {
      const segmentId = toolSegments.get(record.toolCallId);
      return segmentId && segmentId !== record.commandId ? { ...record, commandId: segmentId } : record;
    }),
    messages: messageSegments.size === 0 ? messages : messages.map((message) => {
      const segmentId = messageSegments.get(message.id);
      return segmentId && segmentId !== message.commandId ? { ...message, commandId: segmentId } : message;
    }),
  };
}
