import { Type, type Static } from 'typebox';

const id = Type.String({ minLength: 1, maxLength: 128 });
const day = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' });
const time = Type.String({ pattern: '^(?:[01]\\d|2[0-3]):[0-5]\\d$' });
const nullable = <T extends Parameters<typeof Type.Optional>[0]>(schema: T) => Type.Union([schema, Type.Null()]);
const fields = {
  title: Type.String({ minLength: 1, maxLength: 200 }),
  kind: Type.Union([Type.Literal('item'), Type.Literal('bug')]),
  date: nullable(day),
  time: nullable(time),
  deadline: nullable(Type.Object({ date: day, time }, { additionalProperties: false })),
  important: Type.Boolean(),
  projectId: nullable(id),
  source: nullable(Type.Object({ label: Type.String({ minLength: 1, maxLength: 24 }), quote: Type.String({ minLength: 1, maxLength: 12000 }) }, { additionalProperties: false })),
};
export const DailyDraftSchema = Type.Object(fields, { additionalProperties: false });
export const DailyItemSchema = Type.Object({
  ...fields, id, revision: Type.Integer({ minimum: 1 }), position: Type.Integer(),
  createdAt: Type.String(), completedAt: nullable(Type.String()), taskId: nullable(id),
});
export type DailyDraft = Static<typeof DailyDraftSchema>;
export type DailyItem = Static<typeof DailyItemSchema>;
export const DailyPageSchema = Type.Object({ items: Type.Array(DailyItemSchema), total: Type.Integer(), nextOffset: nullable(Type.Integer()) });
export type DailyView = 'today' | 'later' | 'done' | 'done-today' | 'bugs';
const version = { id, commandId: id, revision: Type.Integer({ minimum: 1 }) };
export const DailyCommandSchema = Type.Union([
  Type.Object({ kind: Type.Literal('create'), commandId: id, items: Type.Array(DailyDraftSchema, { minItems: 1, maxItems: 100 }) }, { additionalProperties: false }),
  Type.Object({ ...version, kind: Type.Literal('edit'), item: DailyDraftSchema }, { additionalProperties: false }),
  Type.Object({ ...version, kind: Type.Literal('complete'), completed: Type.Boolean() }, { additionalProperties: false }),
  Type.Object({ ...version, kind: Type.Literal('sort'), date: Type.Optional(nullable(day)), beforeId: nullable(id) }, { additionalProperties: false }),
  Type.Object({ ...version, kind: Type.Literal('delete') }, { additionalProperties: false }),
]);
export type DailyCommand = Static<typeof DailyCommandSchema>;
export const DailyReceiptSchema = Type.Object({ items: Type.Array(DailyItemSchema) });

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
  text: Type.String({ minLength: 1, maxLength: 12000 }), zone: Type.String({ minLength: 1, maxLength: 100 }),
  fallbackDate: nullable(day),
}, { additionalProperties: false });
export const DailyPreviewSchema = Type.Object({ items: Type.Array(DailyDraftSchema, { maxItems: 50 }) });
export type DailyPreviewInput = Static<typeof DailyPreviewInputSchema>;
export const DailyModelItemsSchema = Type.Array(Type.Object({
  title: fields.title, kind: fields.kind, date: fields.date, time: fields.time, deadline: fields.deadline,
  important: fields.important, project: nullable(Type.String({ maxLength: 200 })), quote: Type.String({ minLength: 1, maxLength: 12000 }),
}, { additionalProperties: false }), { maxItems: 50 });

export const DailyConvertSchema = Type.Object({ ...version, projectId: id, title: fields.title }, { additionalProperties: false });
export type DailyConvert = Static<typeof DailyConvertSchema>;
