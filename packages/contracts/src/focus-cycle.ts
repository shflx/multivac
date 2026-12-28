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
