import { Type } from 'typebox';

export const TaskStatusSchema = Type.Union([
  Type.Literal('idle'), Type.Literal('queued'), Type.Literal('running'),
  Type.Literal('waiting'), Type.Literal('review'), Type.Literal('paused'),
  Type.Literal('done'), Type.Literal('cancelled'), Type.Literal('failed'), Type.Literal('recovery'),
]);
export type TaskStatus = Type.Static<typeof TaskStatusSchema>;
