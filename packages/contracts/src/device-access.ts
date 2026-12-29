import { Type } from 'typebox';
import { DailyItemSchema } from './daily.js';
import { TaskDetailSchema, TaskIdSchema, TaskRunSchema, type TaskControl } from './task.js';
import type { ToolAuthorizationDecision } from './tool-authorization.js';
import { WorkspaceSessionSchema } from './workspace-session.js';

const strict = { additionalProperties: false };

export const AccessIdentitySchema = Type.Union([
  Type.Object({ kind: Type.Literal('local'), authenticated: Type.Literal(true) }, strict),
  Type.Object({ kind: Type.Literal('remote'), authenticated: Type.Literal(false), remoteEnabled: Type.Boolean() }, strict),
  Type.Object({ kind: Type.Literal('device'), authenticated: Type.Literal(true) }, strict),
]);
export type AccessIdentity = Type.Static<typeof AccessIdentitySchema>;

export const DeviceSessionSchema = Type.Object({
  ...Type.Pick(WorkspaceSessionSchema, [
    'sessionId', 'title', 'workspaceId', 'createdAt', 'lastActivityAt', 'navigationRun',
  ]).properties,
  projectTitle: Type.Union([Type.String(), Type.Null()]),
}, strict);
export type DeviceSession = Type.Static<typeof DeviceSessionSchema>;
export const DeviceSessionsSchema = Type.Object({ sessions: Type.Array(DeviceSessionSchema) }, strict);
export type DeviceSessions = Type.Static<typeof DeviceSessionsSchema>;

export const DeviceRunSchema = Type.Pick(TaskRunSchema, [
  'runId', 'taskId', 'sessionId', 'status', 'createdAt', 'updatedAt',
], strict);
export type DeviceRun = Type.Static<typeof DeviceRunSchema>;
export const DeviceTaskDetailSchema = Type.Object({
  ...Type.Pick(TaskDetailSchema, [
    'task', 'events', 'nextEventBefore', 'children', 'totalChildren', 'requests', 'artifacts',
  ]).properties,
  runs: Type.Array(DeviceRunSchema, { maxItems: 100 }),
  dailyItemId: Type.Union([DailyItemSchema.properties.id, Type.Null()]),
}, strict);
export type DeviceTaskDetail = Type.Static<typeof DeviceTaskDetailSchema>;

export const DeviceDailyLinksSchema = Type.Object({
  links: Type.Array(Type.Object({ itemId: DailyItemSchema.properties.id, taskId: TaskIdSchema }, strict), { maxItems: 100 }),
}, strict);
export type DeviceDailyLinks = Type.Static<typeof DeviceDailyLinksSchema>;
export type DeviceAuthorization = Extract<ToolAuthorizationDecision, 'once' | 'deny'>;
export type DeviceControl = Omit<TaskControl, 'action'> & {
  action: Extract<TaskControl['action'], 'start' | 'pause' | 'resume'>;
};
