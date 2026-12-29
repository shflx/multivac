import { FocusRevisionSchema, FocusTimeSchema } from './focus-cycle.js';
import { ScheduleInputRequestSchema } from './schedule.js';
import { Type } from 'typebox';
import { InboxNotificationSchema } from './reminder.js';
import { HumanRequestSchema, DecideHumanRequestSchema } from './human-request.js';
import { ToolAuthorizationRequestSchema } from './tool-authorization.js';
import { McpFactSchemas } from './mcp-schemas.js';

const Id = Type.String({ minLength: 1, maxLength: 512 });
const NullableId = Type.Union([Id, Type.Null()]);
export const InboxKindSchema = Type.Union([Type.Literal('clarification'), Type.Literal('authorization'), Type.Literal('review'), Type.Literal('recovery'), Type.Literal('notification'), Type.Literal('mcp')]);
export const InboxStateSchema = Type.Object({
  revision: Type.Integer({ minimum: 0 }), seen: Type.Boolean(), draft: Type.String({ maxLength: 4000 }),
}, { additionalProperties: false });
export type InboxState = Type.Static<typeof InboxStateSchema>;
export const InboxItemSchema = Type.Object({
  id: Id, kind: InboxKindSchema, revision: Type.Integer({ minimum: 1 }),
  status: Type.Union([Type.Literal('pending'), Type.Literal('answered'), Type.Literal('invalidated'), Type.Literal('expired')]),
  title: Type.String(), createdAt: Type.String(), updatedAt: Type.String(), blocksWork: Type.Boolean(),
  taskId: NullableId, sessionId: NullableId, artifactVersionId: NullableId,
  /** 服务端解析的来源名称，仅供展示；不作为身份或跳转依据。 */
  sourceLabel: Type.Optional(Type.String({ maxLength: 1000 })),
  human: Type.Union([HumanRequestSchema, Type.Null()]),
  authorization: Type.Union([ToolAuthorizationRequestSchema, Type.Null()]),
  mcp: Type.Optional(McpFactSchemas.authorization),
  scheduleInput: Type.Optional(ScheduleInputRequestSchema),
  notification: Type.Optional(InboxNotificationSchema),
  state: InboxStateSchema,
}, { additionalProperties: false });
export type InboxItem = Type.Static<typeof InboxItemSchema>;
export const InboxQuerySchema = Type.Object({
  status: Type.Optional(Type.Union([Type.Literal('pending'), Type.Literal('all')])),
  taskId: Type.Optional(Id),
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000000 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
}, { additionalProperties: false });
export type InboxQuery = Type.Static<typeof InboxQuerySchema>;
export const InboxListSchema = Type.Object({
  items: Type.Array(InboxItemSchema, { maxItems: 100 }), total: Type.Integer({ minimum: 0 }),
  pendingCount: Type.Integer({ minimum: 0 }), unseenCount: Type.Integer({ minimum: 0 }),
  nextOffset: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
}, { additionalProperties: false });
export type InboxList = Type.Static<typeof InboxListSchema>;

export const InboxViewQuerySchema = Type.Object({
  view: Type.Literal('cycle'), status: Type.Union([Type.Literal('pending'), Type.Literal('all')]),
  offset: InboxQuerySchema.properties.offset, limit: InboxQuerySchema.properties.limit,
}, { additionalProperties: false });
const pullFields = { revision: FocusRevisionSchema, lastPulledAt: FocusTimeSchema };
export const PullMetaSchema = Type.Union([
  Type.Object({ ...pullFields, enabled: Type.Literal(false), hasUnpulled: Type.Literal(false) }, { additionalProperties: false }),
  Type.Object({ ...pullFields, enabled: Type.Literal(true), hasUnpulled: Type.Boolean() }, { additionalProperties: false }),
]);
export const InboxViewPageSchema = Type.Object({
  ...InboxListSchema.properties,
  visible: Type.Array(Type.Object({
    id: Id, via: Type.Union([Type.Literal('live'), Type.Literal('pull')]),
  }, { additionalProperties: false }), { maxItems: 100 }),
  pull: PullMetaSchema,
}, { additionalProperties: false });
export type InboxViewQuery = Type.Static<typeof InboxViewQuerySchema>;
export type InboxViewPage = Type.Static<typeof InboxViewPageSchema>;
export type PullMeta = Type.Static<typeof PullMetaSchema>;

export const UpdateInboxStateSchema = Type.Object({
  revision: Type.Integer({ minimum: 0 }), seen: Type.Optional(Type.Literal(true)),
  draft: Type.Optional(Type.String({ maxLength: 4000 })),
}, { additionalProperties: false });
export type UpdateInboxState = Type.Static<typeof UpdateInboxStateSchema>;

/** 通知确认独立于人工决定，不扩大人工请求的可用决定。 */
export const AcknowledgeNotificationSchema = Type.Object({
  commandId: Type.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._:-]+$' }),
  revision: Type.Integer({ minimum: 1 }), decision: Type.Literal('acknowledge'),
  answer: Type.Optional(Type.String({ maxLength: 0 })),
}, { additionalProperties: false });
const rememberMcpDecision = <T extends 'always-tool' | 'always-service'>(decision: T) => Type.Object({
  commandId: Type.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._:-]+$' }),
  revision: Type.Integer({ minimum: 1 }), decision: Type.Literal(decision),
  answer: Type.Optional(Type.String({ maxLength: 0 })),
}, { additionalProperties: false });
export const InboxDecisionSchema = Type.Union([DecideHumanRequestSchema, AcknowledgeNotificationSchema,
  rememberMcpDecision('always-tool'), rememberMcpDecision('always-service')]);
export type InboxDecision = Type.Static<typeof InboxDecisionSchema>;

/** 查看不改变待处理事实；稳定身份作为同时间请求的最后排序键。 */
export function compareInboxItems(a: InboxItem, b: InboxItem): number {
  return Number(b.blocksWork) - Number(a.blocksWork) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}
