import { AgentIdSchema, AssistantExecutorSchema } from './agent.js';
import { DailyReferenceIdsSchema } from './daily-reference.js';
import { NoteIdSchema } from './notes.js';
import { Type, type TProperties } from 'typebox';
import { AssistantExecutionErrorSchema } from './assistant-error.js';
import { AssistantQuoteSchema } from './assistant-session.js';
import { CurrentViewSnapshotSchema } from './current-view.js';
import { AssistantToolResultSchema } from './internal-tools.js';
import { ToolAuthorizationRequestSchema } from './tool-authorization.js';
import { BookReferenceSchema, ReadingMessageSourceSchema, ReadingReferenceKindSchema, ReadingAdjacentPagesSchema } from './reading.js';

export const ASSISTANT_TURN_BODY_LIMIT_BYTES = 80 * 1024;
export const ASSISTANT_COMMAND_ID_MAX_LENGTH = 128;
export const ASSISTANT_EVENT_REPLAY_MAX_LIMIT = 500;
export const ASSISTANT_SSE_EVENT_NAME = 'assistant-event';

/**
 * 全局事件流：`GET /api/events?after=<全局游标>&windowId=<窗口 id>`，每个窗口一条，承载所有会话的公共事件与工作台变更。
 * - 会话公共事件：事件名 `ASSISTANT_SSE_EVENT_NAME`，带 `id: cursor`；先按游标回放全部会话，再接实时事件，客户端按 `assistantSessionId` 分发。
 * - 工作台变更（含 `workbench.connected` 与只给本窗口的 `window.navigate`）：事件名 `WORKBENCH_SSE_EVENT_NAME`，不带游标、不回放。
 * `after` 缺失时从 0 开始，与 `Last-Event-ID` 冲突或不合法时 400，游标过期时在开流前返回 409 `EVENT_CURSOR_EXPIRED`。
 */
export const GLOBAL_EVENTS_PATH = '/api/events';

const NonEmptyString = Type.String({ minLength: 1 });
const OpaqueReference = Type.String({ minLength: 1, maxLength: 512 });
const NullableReference = Type.Union([OpaqueReference, Type.Null()]);
const CommandId = Type.String({
  minLength: 1,
  maxLength: ASSISTANT_COMMAND_ID_MAX_LENGTH,
  pattern: '^[A-Za-z0-9._:-]+$',
});
const AssistantSessionId = Type.String({ minLength: 1, maxLength: 128 });
const EventCursor = Type.String({ minLength: 1, pattern: '^(0|[1-9][0-9]*)$' });
/**
 * 发送时附带的上下文引用：Multivac 侧栏把用户正在看的对象告诉 Multivac，用于理解“这个”。
 * - workspace-session：工作区的当前焦点会话；
 * - project：设置 · 项目页选中的项目。
 * 客户端只给出 id，服务端核对存在后自行读取标题与内容，以用户数据形式交给模型，不改变权限。
 */
const ContextRefId = Type.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._:-]+$' });
export const AssistantContextRefSchema = Type.Union([
  Type.Object({ kind: Type.Literal('daily-items'), itemIds: DailyReferenceIdsSchema }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal('note'), snapshotId: NoteIdSchema }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal('book'), reference: BookReferenceSchema, pageReference: Type.Optional(BookReferenceSchema), referenceKind: Type.Optional(ReadingReferenceKindSchema), adjacentPages: Type.Optional(ReadingAdjacentPagesSchema), sourceMessage: Type.Optional(ReadingMessageSourceSchema) }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal('task'), taskId: ContextRefId }, { additionalProperties: false }),
  Type.Object(
    { kind: Type.Literal('workspace-session'), sessionId: ContextRefId },
    { additionalProperties: false },
  ),
  Type.Object(
    { kind: Type.Literal('project'), projectId: ContextRefId },
    { additionalProperties: false },
  ),
]);
export type AssistantContextRef = Type.Static<typeof AssistantContextRefSchema>;
const ContextRefs = Type.Array(AssistantContextRefSchema, { maxItems: 1 });

export const AssistantStreamingBehaviorSchema = Type.Union([
  Type.Literal('steer'),
  Type.Literal('followUp'),
]);
export type AssistantStreamingBehavior = Type.Static<typeof AssistantStreamingBehaviorSchema>;

export const SendAssistantMessageCommandSchema = Type.Object(
  {
    commandId: CommandId,
    assistantSessionId: AssistantSessionId,
    text: Type.String({ maxLength: 12 * 1024 }),
    /** 仅显式稳定身份选择本轮执行者，正文中的 @ 是普通数据。 */
    agentId: Type.Optional(AgentIdSchema),
    attachmentDraftId: Type.Optional(ContextRefId),
    imageIds: Type.Optional(Type.Array(Type.String({ pattern: '^[a-f0-9]{64}$' }), { maxItems: 4, uniqueItems: true })),
    contextRefs: ContextRefs,
    /** 引用是本次追问的用户数据，与正文一同交给 Pi；缺省表示没有引用。 */
    quote: Type.Optional(AssistantQuoteSchema),
    streamingBehavior: Type.Optional(AssistantStreamingBehaviorSchema),
    /**
     * 发出这条消息的窗口的当前视图（只由全局 Multivac 使用）：面板、当前工作区与栏位、管理页与选中对象，
     * 只含 id。它描述的是发送时的界面，不是发送内容：不进入幂等指纹、不写入回执，只作为这一轮的来源记在内存中。
     */
    view: Type.Optional(CurrentViewSnapshotSchema),
  },
  { additionalProperties: false, anyOf: [{ properties: { text: { minLength: 1 } } }, { required: ['imageIds'], properties: { imageIds: { minItems: 1 } } }, { required: ['attachmentDraftId'] }] },
);
export type SendAssistantMessageCommand =Type.Static<typeof SendAssistantMessageCommandSchema>;

export const CancelAssistantTurnCommandSchema = Type.Object(
  {
    commandId: CommandId,
    assistantSessionId: AssistantSessionId,
  },
  { additionalProperties: false },
);
export type CancelAssistantTurnCommand = Type.Static<typeof CancelAssistantTurnCommandSchema>;

export const AssistantCommandStatusSchema = Type.Union([
  Type.Literal('unknown'),
  Type.Literal('accepted'),
  Type.Literal('handed_to_pi'),
  Type.Literal('running'),
  Type.Literal('terminal'),
]);
export type AssistantCommandStatus = Type.Static<typeof AssistantCommandStatusSchema>;

export const AssistantCommandTerminalOutcomeSchema = Type.Union([
  Type.Literal('accepted'),
  Type.Literal('succeeded'),
  Type.Literal('failed'),
  Type.Literal('cancelled'),
  Type.Literal('rejected'),
]);
export type AssistantCommandTerminalOutcome = Type.Static<
  typeof AssistantCommandTerminalOutcomeSchema
>;

export const AssistantCommandKindSchema = Type.Union([
  Type.Literal('send'),
  Type.Literal('cancel'),
]);
export type AssistantCommandKind = Type.Static<typeof AssistantCommandKindSchema>;

export const AssistantCommandErrorSchema = Type.Object(
  {
    code: NonEmptyString,
    message: NonEmptyString,
  },
  { additionalProperties: false },
);
export type AssistantCommandError = Type.Static<typeof AssistantCommandErrorSchema>;

export const AssistantCommandReceiptSchema = Type.Object(
  {
    commandId: CommandId,
    assistantSessionId: AssistantSessionId,
    kind: AssistantCommandKindSchema,
    executor: Type.Optional(AssistantExecutorSchema),
    status: AssistantCommandStatusSchema,
    terminalOutcome: Type.Union([AssistantCommandTerminalOutcomeSchema, Type.Null()]),
    error: Type.Union([AssistantCommandErrorSchema, Type.Null()]),
    runtimeSessionId: NullableReference,
    runtimeEntryId: NullableReference,
    runtimeTurnRef: NullableReference,
    createdAt: NonEmptyString,
    updatedAt: NonEmptyString,
  },
  { additionalProperties: false },
);
export type AssistantCommandReceipt = Type.Static<typeof AssistantCommandReceiptSchema>;

export const AssistantCommandReconciliationResponseSchema = Type.Object(
  {
    commandId: CommandId,
    status: AssistantCommandStatusSchema,
    receipt: Type.Union([AssistantCommandReceiptSchema, Type.Null()]),
  },
  { additionalProperties: false },
);
export type AssistantCommandReconciliationResponse = Type.Static<
  typeof AssistantCommandReconciliationResponseSchema
>;

const PublicEventBase = {
  cursor: EventCursor,
  eventId: NonEmptyString,
  assistantSessionId: AssistantSessionId,
  commandId: Type.Union([CommandId, Type.Null()]),
  occurredAt: NonEmptyString,
};

function publicEvent<TType extends string, T extends TProperties>(type: TType, data: T) {
  return Type.Object(
    { ...PublicEventBase, type: Type.Literal(type), data: Type.Object(data, { additionalProperties: false }) },
    { additionalProperties: false },
  );
}

export const AssistantPublicEventSchema = Type.Union([
  publicEvent('assistant.command.accepted', { kind: AssistantCommandKindSchema, executor: Type.Optional(AssistantExecutorSchema) }),
  publicEvent('assistant.command.handed_to_pi', {
    kind: AssistantCommandKindSchema,
    dispatchMode: Type.Union([
      Type.Literal('prompt'),
      Type.Literal('steer'),
      Type.Literal('followUp'),
      Type.Literal('abort'),
    ]),
  }),
  publicEvent('assistant.command.rejected', { error: AssistantCommandErrorSchema }),
  publicEvent('assistant.command.reconciled', {
    status: AssistantCommandStatusSchema,
    terminalOutcome: Type.Union([AssistantCommandTerminalOutcomeSchema, Type.Null()]),
    error: Type.Union([AssistantCommandErrorSchema, Type.Null()]),
  }),
  publicEvent('assistant.run.processing', {}),
  publicEvent('assistant.turn.started', { turnRef: NullableReference }),
  publicEvent('assistant.turn.ended', {}),
  publicEvent('assistant.message.delta', {
    runtimeSessionId: OpaqueReference,
    messageId: OpaqueReference,
    delta: Type.String(),
  }),
  publicEvent('assistant.thinking.delta', {
    runtimeSessionId: OpaqueReference,
    messageId: OpaqueReference,
    delta: Type.String(),
    deltaTruncated: Type.Boolean(),
  }),
  publicEvent('assistant.message.changed', {
    messageId: OpaqueReference,
    role: Type.Union([Type.Literal('user'), Type.Literal('assistant'), Type.Literal('tool')]),
  }),
  // 工具记录只投影输入，结果正文不进入公共事件；内部工具成功时只公开白名单中的结果摘要与对象。
  publicEvent('assistant.tool.started', {
    toolCallId: OpaqueReference,
    toolName: NonEmptyString,
    inputText: Type.String(),
    inputTruncated: Type.Boolean(),
  }),
  publicEvent('assistant.tool.updated', {
    toolCallId: OpaqueReference,
    toolName: NonEmptyString,
  }),
  publicEvent('assistant.tool.ended', {
    toolCallId: OpaqueReference,
    toolName: NonEmptyString,
    isError: Type.Boolean(),
    result: Type.Optional(AssistantToolResultSchema),
  }),
  publicEvent('assistant.queue.updated', {
    steeringCount: Type.Integer({ minimum: 0 }),
    followUpCount: Type.Integer({ minimum: 0 }),
  }),
  publicEvent('assistant.retry.started', {
    scope: Type.Union([Type.Literal('run'), Type.Literal('summarization')]),
    attempt: Type.Integer({ minimum: 0 }),
    maxAttempts: Type.Integer({ minimum: 0 }),
    // 退避等待与原因类别；早期持久化的事件没有这两项，因此可缺省。
    delayMs: Type.Optional(Type.Integer({ minimum: 0 })),
    reason: Type.Optional(Type.Union([
      Type.Literal('network'),
      Type.Literal('rate_limit'),
      Type.Literal('server'),
      Type.Literal('unknown'),
    ])),
  }),
  publicEvent('assistant.retry.ended', {
    scope: Type.Union([Type.Literal('run'), Type.Literal('summarization')]),
    attempt: Type.Integer({ minimum: 0 }),
    outcome: Type.Union([
      Type.Literal('succeeded'),
      Type.Literal('failed'),
      Type.Literal('cancelled'),
      Type.Literal('unknown'),
    ]),
  }),
  publicEvent('assistant.compaction.started', {
    reason: Type.Union([Type.Literal('manual'), Type.Literal('threshold'), Type.Literal('overflow')]),
  }),
  publicEvent('assistant.compaction.ended', {
    reason: Type.Union([Type.Literal('manual'), Type.Literal('threshold'), Type.Literal('overflow')]),
    status: Type.Union([
      Type.Literal('succeeded'),
      Type.Literal('failed'),
      Type.Literal('cancelled'),
    ]),
    willRetry: Type.Boolean(),
    errorCode: Type.Optional(NonEmptyString),
  }),
  // 目录外访问的授权请求：创建时为待授权，离开待授权（批准、拒绝、取消、过期、失效）时再发一次。
  // 载荷是请求的完整快照；toolCallId 在 request 内，与 assistant.tool.* 事件对应。
  publicEvent('assistant.authorization.requested', { request: ToolAuthorizationRequestSchema }),
  publicEvent('assistant.authorization.resolved', { request: ToolAuthorizationRequestSchema }),
  publicEvent('assistant.run.succeeded', {}),
  publicEvent('assistant.run.failed', { error: Type.Optional(AssistantExecutionErrorSchema) }),
  publicEvent('assistant.run.cancelled', {}),
]);
export type AssistantPublicEvent = Type.Static<typeof AssistantPublicEventSchema>;

/**
 * 补漏读取：`GET /api/sessions/:id/events?after=&until=[&limit=]`（全局 Multivac 为 `/api/assistant/events?…`），
 * 只读这个会话 cursor 在 (after, until] 之间的公共事件，按 cursor 升序，每次最多 limit 条（缺省与上限都是
 * `ASSISTANT_EVENT_REPLAY_MAX_LIMIT`）。`hasMore` 为 true 时以本页最后一条的 cursor 作为 after 继续读取。
 * `after` 与 `until` 必填，缺一或不合法时 400（这条路径不提供事件流，事件推送只经全局事件流 `GLOBAL_EVENTS_PATH`）。
 * 会话不存在或已归档时 404；游标过期返回 409 `EVENT_CURSOR_EXPIRED`。
 */
export const AssistantEventRangeResponseSchema = Type.Object(
  {
    events: Type.Array(AssistantPublicEventSchema),
    hasMore: Type.Boolean(),
  },
  { additionalProperties: false },
);
export type AssistantEventRangeResponse = Type.Static<typeof AssistantEventRangeResponseSchema>;
