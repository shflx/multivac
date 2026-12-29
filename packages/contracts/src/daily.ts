import { Type, type Static } from 'typebox';
import { IMAGE_LIMITS, ImageAttachmentSchema } from './images.js';
import { WorkspaceSessionIdSchema, WorkspaceSessionSchema } from './workspace-session.js';
import { DailyTitleSchema } from './daily-title.js';

const id = Type.String({ minLength: 1, maxLength: 128 });
const day = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' });
const time = Type.String({ pattern: '^(?:[01]\\d|2[0-3]):[0-5]\\d$' });
const nullable = <T extends Parameters<typeof Type.Optional>[0]>(schema: T) => Type.Union([schema, Type.Null()]);
export const DailyImageSchema = Type.Object({
  id,
  name: Type.String({ minLength: 1, maxLength: 200 }),
  mimeType: Type.String({ minLength: 1, maxLength: 64 }),
  bytes: Type.Integer({ minimum: 1 }),
}, { additionalProperties: false });
export type DailyImage = Static<typeof DailyImageSchema>;
export function dailyImageUrl(imageId: string): string {
  return `/api/daily/images/${encodeURIComponent(imageId)}`;
}
export const DailyImageUploadSchema = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 200 }),
  data: Type.String({ minLength: 4, maxLength: 4 * Math.ceil(IMAGE_LIMITS.bytes / 3) }),
}, { additionalProperties: false });
export type DailyImageUpload = Static<typeof DailyImageUploadSchema>;
const fields = {
  title: DailyTitleSchema,
  date: nullable(day),
  time: nullable(time),
  deadline: nullable(Type.Object({ date: day, time }, { additionalProperties: false })),
  important: Type.Boolean(),
  projectId: nullable(id),
  source: nullable(Type.Object({ label: Type.String({ minLength: 1, maxLength: 24 }), quote: Type.String({ minLength: 1, maxLength: 12000 }) }, { additionalProperties: false })),
  images: Type.Optional(Type.Array(DailyImageSchema, { maxItems: IMAGE_LIMITS.count })),
};
export const DailyDraftSchema = Type.Object(fields, { additionalProperties: false });
export const DailyPhaseSchema = Type.Union([
  Type.Object({ state: Type.Literal('todo') }, { additionalProperties: false }),
  Type.Object({ state: Type.Literal('doing') }, { additionalProperties: false }),
  Type.Object({ state: Type.Literal('parked'), since: Type.String(), reason: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })) }, { additionalProperties: false }),
]);
export type DailyPhase = Static<typeof DailyPhaseSchema>;
const session = { type: Type.Literal('session'), sessionId: id };
const terminal = { type: Type.Literal('terminal'), terminalId: id };
const task = { type: Type.Literal('task'), taskId: id };
export const DailyRefSchema = Type.Union([
  Type.Object(session, { additionalProperties: false }),
  Type.Object(terminal, { additionalProperties: false }),
  Type.Object(task, { additionalProperties: false }),
]);
export type DailyRef = Static<typeof DailyRefSchema>;
export const DailyItemSchema = Type.Object({
  ...fields, id, revision: Type.Integer({ minimum: 1 }), position: Type.Integer(),
  createdAt: Type.String(), completedAt: nullable(Type.String()), phase: DailyPhaseSchema,
  memo: Type.Optional(Type.String({ minLength: 1, maxLength: 10000 })),
}, { additionalProperties: false });
export type DailyDraft = Static<typeof DailyDraftSchema>;
export type DailyItem = Static<typeof DailyItemSchema>;
const work = {
  title: Type.String(), label: Type.String(), progress: nullable(Type.String()), activityAt: nullable(Type.String()),
  running: nullable(Type.Boolean()), attention: nullable(Type.Enum(['review', 'view'])),
  openable: Type.Boolean(), newResult: Type.Boolean(),
};
export const DailyWorkSchema = Type.Union([
  Type.Object({ ...session, ...work, navigationRun: WorkspaceSessionSchema.properties.navigationRun,
    archived: Type.Optional(Type.Boolean()) }, { additionalProperties: false }),
  Type.Object({ ...terminal, ...work }, { additionalProperties: false }),
  Type.Object({ ...task, ...work }, { additionalProperties: false }),
]);
export type DailyWork = Static<typeof DailyWorkSchema>;
const zone = Type.String({ minLength: 1, maxLength: 100 });
const cursor = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
export const DailyReadsSchema = Type.Array(Type.Object({ sessionId: WorkspaceSessionIdSchema, cursor }, { additionalProperties: false }));
export const DailyUnassignedInputSchema = Type.Object({
  zone, offset: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }), limit: Type.Integer({ minimum: 1, maximum: 100 }),
  reads: DailyReadsSchema,
}, { additionalProperties: false });
export type DailyUnassignedInput = Static<typeof DailyUnassignedInputSchema>;
export const DailyUnassignedPageSchema = Type.Object({
  items: Type.Array(DailyWorkSchema), total: Type.Integer(), nextOffset: nullable(Type.Integer()),
  targets: Type.Array(Type.Pick(DailyItemSchema, ['id', 'revision', 'title'])),
}, { additionalProperties: false });
export type DailyUnassignedPage = Static<typeof DailyUnassignedPageSchema>;
export const DailyPageSchema = Type.Object({
  items: Type.Array(DailyItemSchema), total: Type.Integer(), nextOffset: nullable(Type.Integer()),
  links: Type.Optional(Type.Record(Type.String(), Type.Array(DailyWorkSchema))),
  result: Type.Optional(Type.Record(Type.String(), Type.String())), hasEarlier: Type.Optional(Type.Boolean()),
});
export type DailyPage = Static<typeof DailyPageSchema>;
export const DailyViewSchema = Type.Enum(['today', 'later', 'done', 'done-today', 'doing', 'parked']);
export type DailyView = Static<typeof DailyViewSchema>;
const version = { id, commandId: id, revision: Type.Integer({ minimum: 1 }) };
export const DailyCommandSchema = Type.Union([
  Type.Object({ kind: Type.Literal('create'), commandId: id, items: Type.Array(DailyDraftSchema, { minItems: 1, maxItems: 100 }) }, { additionalProperties: false }),
  Type.Object({
    ...version,
    kind: Type.Literal('edit'),
    item: DailyDraftSchema,
    /** 省略时保留原便签；显式传入字符串或 null 时与基础字段一同原子更新。 */
    memo: Type.Optional(nullable(Type.String({ maxLength: 10000 }))),
  }, { additionalProperties: false }),
  Type.Object({ ...version, kind: Type.Literal('memo'), memo: nullable(Type.String({ maxLength: 10000 })) }, { additionalProperties: false }),
  Type.Object({ ...version, kind: Type.Literal('park'), reason: Type.Optional(Type.String({ maxLength: 500 })) }, { additionalProperties: false }),
  Type.Object({ ...version, kind: Type.Literal('resume') }, { additionalProperties: false }),
  Type.Object({ ...version, kind: Type.Literal('complete'), completed: Type.Boolean(), confirmRunning: Type.Optional(Type.Boolean()) }, { additionalProperties: false }),
  Type.Object({ ...version, kind: Type.Literal('sort'), date: Type.Optional(nullable(day)), beforeId: nullable(id) }, { additionalProperties: false }),
  Type.Object({ ...version, kind: Type.Literal('delete') }, { additionalProperties: false }),
]);
export type DailyCommand = Static<typeof DailyCommandSchema>;
export const DailyReceiptSchema = Type.Object({ items: Type.Array(DailyItemSchema) }, { additionalProperties: false });
export type DailyReceipt = Static<typeof DailyReceiptSchema>;
const candidate = { commandId: id, ref: DailyRefSchema, zone, readCursor: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })) };
export const DailyLinkCommandSchema = Type.Union([
  Type.Object({ kind: Type.Literal('claim'), ...candidate, target: Type.Union([
    // 省略时跟随认领时的来源项目，null 明确不关联，ID 明确选择项目。
    Type.Object({ new: Type.Literal(true), title: fields.title, projectId: Type.Optional(fields.projectId) }, { additionalProperties: false }),
    Type.Object({ id, revision: version.revision }, { additionalProperties: false }),
  ]) }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal('ignore'), ...candidate }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal('unlink'), ...version, ref: DailyRefSchema }, { additionalProperties: false }),
]);
export type DailyLinkCommand = Static<typeof DailyLinkCommandSchema>;

export function dailyDate(at: Date, zone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at);
  return ['year', 'month', 'day'].map(type => parts.find(part => part.type === type)?.value).join('-');
}

/** 按日历日期加减天数，不按本地时钟上的 24 小时偏移。 */
export function shiftDailyDate(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

export function validDailyDate(date: string): boolean {
  const value = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(value.valueOf()) && value.toISOString().slice(0, 10) === date;
}

export const DailyPreviewInputSchema = Type.Object({
  text: Type.String({ maxLength: 12000 }), zone: Type.String({ minLength: 1, maxLength: 100 }),
  fallbackDate: nullable(day),
  images: Type.Optional(Type.Array(Type.String({ minLength: 4, maxLength: 4 * Math.ceil(IMAGE_LIMITS.bytes / 3) }),
    { minItems: 1, maxItems: IMAGE_LIMITS.count })),
}, { additionalProperties: false });
const DailyPreviewItemSchema = Type.Object({
  draft: DailyDraftSchema,
  review: Type.Array(Type.Union([Type.Literal('quote'), Type.Literal('date'), Type.Literal('deadline')]), { maxItems: 3 }),
  deadlineTime: Type.Optional(time),
});
export const DailyPreviewSchema = Type.Object({ items: Type.Array(DailyPreviewItemSchema, { maxItems: 50 }), skipped: Type.Integer({ minimum: 0 }) });
export type DailyPreviewResult = Static<typeof DailyPreviewSchema>;
export type DailyPreviewInput = Static<typeof DailyPreviewInputSchema>;
export const DailyModelItemSchema = Type.Object({
  title: fields.title, time: fields.time,
  date: Type.Optional(Type.Unknown()), deadline: Type.Optional(Type.Unknown()),
  dateText: Type.Optional(nullable(Type.String({ maxLength: 100 }))),
  deadlineDateText: Type.Optional(nullable(Type.String({ maxLength: 100 }))),
  historicalChat: Type.Optional(Type.Boolean()),
  important: fields.important, project: nullable(Type.String({ maxLength: 200 })), quote: Type.Optional(Type.Unknown()),
}, { additionalProperties: false });

export const DailyOpenSessionSchema = Type.Object(version, { additionalProperties: false });
export type DailyOpenSession = Static<typeof DailyOpenSessionSchema>;
/** images 只在首次写入草稿时返回：事项图片已复制为该会话的草稿图片，由界面放进输入框。 */
export const DailyOpenSessionResultSchema = Type.Object({
  session: WorkspaceSessionSchema,
  images: Type.Array(Type.Object({ name: Type.String(), image: ImageAttachmentSchema }), { maxItems: IMAGE_LIMITS.count }),
});

export type DailyOpenSessionResult = Static<typeof DailyOpenSessionResultSchema>;

const taskFields = { commandId: id, projectId: id, title: fields.title };
export const DailyConvertSchema = Type.Union([
  Type.Object({
    kind: Type.Literal('convert'), ...version, projectId: fields.projectId, title: fields.title,
    note: Type.Optional(Type.Refine(Type.String(), value => value.trim().length <= 2000)),
  }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal('createWithTask'), draft: DailyDraftSchema, ...taskFields }, { additionalProperties: false }),
]);
export const DailyConvertReceiptSchema = Type.Object({ items: Type.Array(DailyItemSchema, { minItems: 1, maxItems: 1 }), createdTaskId: id });
export type DailyConvertReceipt = Static<typeof DailyConvertReceiptSchema>;
export type DailyConvert = Static<typeof DailyConvertSchema>;
export type ConvertExisting = Extract<DailyConvert, { kind: 'convert' }>;
