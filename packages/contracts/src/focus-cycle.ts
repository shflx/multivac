import { Type } from 'typebox';

const strict = { additionalProperties: false };
const Minute = Type.Integer({ minimum: 1, maximum: 180 });
export const FocusTimeSchema = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
export const FocusRevisionSchema = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const Phase = Type.Union([Type.Literal('harvest'), Type.Literal('focus'), Type.Literal('rest')]);
const base = { revision: FocusRevisionSchema };
const common = {
  ...base, lastPulledAt: FocusTimeSchema,
  minutes: Type.Object({ harvest: Minute, focus: Minute, rest: Minute }, strict),
};
export const FocusCycleSchema = Type.Union([
  Type.Object({ ...common, phase: Type.Literal('off') }, strict),
  Type.Object({ ...common, phase: Phase, startedAt: FocusTimeSchema, endsAt: FocusTimeSchema }, strict),
]);
export const FocusControlSchema = Type.Union([
  Type.Object({ ...base, action: Type.Literal('enter'), phase: Phase }, strict),
  Type.Object({ ...base, action: Type.Literal('extend') }, strict),
  Type.Object({ ...base, action: Type.Literal('disable') }, strict),
  Type.Object({ ...base, action: Type.Literal('enable') }, strict),
  Type.Object({ ...base, action: Type.Literal('setMinutes'), phase: Phase, minutes: Minute }, strict),
]);
export const InboxPullSchema = Type.Object(base, strict);
export const FocusWriteResultSchema = Type.Object(base, strict);
export const DesktopClockSchema = Type.Object({ cycle: FocusCycleSchema, serverNow: FocusTimeSchema }, strict);
export type FocusCycle = Type.Static<typeof FocusCycleSchema>;
export type FocusControl = Type.Static<typeof FocusControlSchema>;
export type InboxPull = Type.Static<typeof InboxPullSchema>;
export type FocusWriteResult = Type.Static<typeof FocusWriteResultSchema>;
export type DesktopClock = Type.Static<typeof DesktopClockSchema>;

export const FocusSegmentSchema = Type.Object({
  phase: Phase, startedAt: FocusTimeSchema, endedAt: FocusTimeSchema,
}, strict);
export type FocusSegment = Type.Static<typeof FocusSegmentSchema>;

export const FocusTimeStatisticsSchema = Type.Object({
  revision: FocusRevisionSchema, serverNow: FocusTimeSchema, trackingStartedAt: FocusTimeSchema,
  timeZone: Type.String({ minLength: 1, maxLength: 100 }),
  daily: Type.Array(Type.Object({
    date: Type.String({ pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' }),
    from: FocusTimeSchema, until: FocusTimeSchema, segments: Type.Array(FocusSegmentSchema),
  }, strict), { minItems: 30, maxItems: 30 }),
  running: Type.Union([Type.Null(), Type.Object({ phase: Phase, endsAt: FocusTimeSchema }, strict)]),
}, strict);
export type FocusTimeStatistics = Type.Static<typeof FocusTimeStatisticsSchema>;
