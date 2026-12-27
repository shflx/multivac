import { TaskAttachmentSchema, TaskInputSnapshotSchema } from './task-attachment.js';
import { SkillRefSchema } from './skill.js';
import { Type } from 'typebox';
import { WorkingDirectorySchema } from './workspace-session.js';
import { CompletionReportSchema, HumanRequestSchema } from './human-request.js';
import { ArtifactVersionSchema } from './artifact.js';
import { DEFAULT_TASK_BUDGET_MILLIS } from './preferences.js';
import { AgentIdSchema } from './agent.js';

import { TaskStatusSchema, type TaskStatus } from './task-status.js';
export { TaskStatusSchema, type TaskStatus } from './task-status.js';

export const TaskIdSchema = Type.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._:-]+$' });
/** 审核中表示已经交付，可放行依赖，但不表示审核通过或子任务已完成。 */
export function satisfiesTaskDependency(status: TaskStatus): boolean {
  return status === 'review' || status === 'done';
}
const NullableId = Type.Union([TaskIdSchema, Type.Null()]);
const Text = Type.String({ maxLength: 16000 });
const Title = Type.String({ minLength: 1, maxLength: 200 });
const Priority = Type.Union([Type.Literal('high'), Type.Literal('medium'), Type.Literal('low')]);
const Dependencies = Type.Array(TaskIdSchema, { maxItems: 100, uniqueItems: true });
export const TaskBudgetSchema = Type.Object({
  maxRuns: Type.Integer({ minimum: 1, maximum: 100 }),
  maxMillis: Type.Integer({ minimum: 1000, maximum: 86400000 }),
  maxOutputBytes: Type.Integer({ minimum: 1024, maximum: 64 * 1024 * 1024 }),
}, { additionalProperties: false });
export type TaskBudget = Type.Static<typeof TaskBudgetSchema>;

/** 任务树共享的默认预算：执行时长取自偏好默认值（6 小时），次数与输出字节固定。 */
export const DEFAULT_TASK_BUDGET = { maxRuns: 20, maxMillis: DEFAULT_TASK_BUDGET_MILLIS, maxOutputBytes: 16 * 1024 * 1024 };
const TaskFields = {
  skill: Type.Optional(SkillRefSchema),
  humanOnly: Type.Optional(Type.Boolean()),
  /** 执行智能体（命名执行配置）；旧记录缺省按默认的通用执行处理。只决定模型、推理等级与执行说明，不改变权限。 */
  agentId: Type.Optional(AgentIdSchema),
  title: Title,
  goal: Type.String({ minLength: 1, maxLength: 16000 }),
  projectId: NullableId,
  scope: Text,
  priority: Priority,
  acceptance: Type.Boolean(),
  acceptanceCriteria: Text,
  groupId: NullableId,
  parentTaskId: NullableId,
  dependencyIds: Dependencies,
  budget: Type.Optional(TaskBudgetSchema),
};

/** 只有新建且未指定验收设置的 Agent 子任务默认随顶层验收。 */
export function taskAcceptanceDefaults(input: { parentTaskId?: string | null; humanOnly?: boolean; acceptance?: boolean }): {
  acceptance: boolean; acceptanceMode?: 'top-level';
} {
  return input.parentTaskId && !input.humanOnly && input.acceptance === undefined
    ? { acceptance: true, acceptanceMode: 'top-level' }
    : { acceptance: input.acceptance ?? true };
}

/** Task 是长期目标；运行引用为空时，不能从目标文字推断执行事实。 */
export const TaskSchema = Type.Object({
  taskId: TaskIdSchema, ...TaskFields, toolAutoReviewEnabled: Type.Optional(Type.Boolean()),
  toolAutoReviewRevision: Type.Optional(Type.Integer({ minimum: 1 })),
  acceptanceMode: Type.Optional(Type.Literal('top-level')),
  status: TaskStatusSchema,
  revision: Type.Integer({ minimum: 1 }),
  sessionId: NullableId,
  currentRunId: NullableId,
  reason: Text,
  nextStep: Text,
  createdAt: Type.String(), updatedAt: Type.String(),
  completedAt: Type.Union([Type.String(), Type.Null()]),
  deletedAt: Type.Optional(Type.String()),
  forceCancellation: Type.Optional(Type.Object({
    at: Type.String(), runId: TaskIdSchema, nativePendingIds: Type.Array(TaskIdSchema),
    pendingToolIds: Type.Array(TaskIdSchema), requiredProcessIds: Type.Array(TaskIdSchema),
  }, { additionalProperties: false })),
  pauseSource: Type.Optional(Type.Union([Type.Literal('user'), Type.Literal('human'), Type.Literal('budget'), Type.Literal('environment'), Type.Null()])),
  feedback: Type.Optional(Text),
  /** 已保存人工决定后的待继续意图；后台核对后与新 Run 原子结算，回执本身不表示执行开始。 */
  humanResumeIntent: Type.Optional(Type.Union([Type.Null(), Type.Object({
    commandId: TaskIdSchema, requestId: TaskIdSchema, runId: NullableId,
    boundary: Type.String({ pattern: '^[a-f0-9]{64}$' }),
  }, { additionalProperties: false })])),
  artifactVersionId: Type.Optional(NullableId),
  executionTaskId: Type.Optional(TaskIdSchema),
  executionProgress: Type.Optional(Type.Union([Type.Literal('pending'), Type.Literal('processing'), Type.Literal('ready'), Type.Literal('paused')])),
  completionReport: Type.Optional(CompletionReportSchema),
}, { additionalProperties: false });
export type Task = Type.Static<typeof TaskSchema>;

export const CreateTaskSchema = Type.Object({
  toolAutoReviewEnabled: Type.Optional(Type.Boolean()),
  skill: Type.Optional(SkillRefSchema),
  commandId: TaskIdSchema,
  attachmentDraftId: Type.Optional(TaskIdSchema),
  title: Title, goal: TaskFields.goal, humanOnly: Type.Optional(Type.Boolean()),
  projectId: Type.Optional(NullableId), scope: Type.Optional(Text),
  priority: Type.Optional(Priority), acceptance: Type.Optional(Type.Boolean()),
  acceptanceCriteria: Type.Optional(Text), groupId: Type.Optional(NullableId),
  parentTaskId: Type.Optional(NullableId), dependencyIds: Type.Optional(Dependencies),
  budget: Type.Optional(TaskBudgetSchema),
  agentId: Type.Optional(AgentIdSchema),
}, { additionalProperties: false });
export type CreateTask = Type.Static<typeof CreateTaskSchema>;
export const TaskProposalPayloadSchema = Type.Omit(CreateTaskSchema, ['commandId', 'toolAutoReviewEnabled'], { additionalProperties: false });
export type TaskProposalPayload = Type.Static<typeof TaskProposalPayloadSchema>;
/** 任务确认卡上用户的选择：执行智能体。提议参数里的 agentId 只是卡上的默认值，以这里为准。 */
export const TaskProposalOptionsSchema = Type.Object({ agentId: AgentIdSchema }, { additionalProperties: false });
export type TaskProposalOptions = Type.Static<typeof TaskProposalOptionsSchema>;
export const AgentTaskPatchSchema = Type.Partial(Type.Object(TaskFields), { additionalProperties: false, minProperties: 1 });
export const UpdateTaskSchema = Type.Object({
  commandId: TaskIdSchema, revision: Type.Integer({ minimum: 1 }),
  patch: Type.Partial(Type.Object({ ...TaskFields, toolAutoReviewEnabled: Type.Boolean() }), { additionalProperties: false, minProperties: 1 }),
}, { additionalProperties: false });
export type UpdateTask = Type.Static<typeof UpdateTaskSchema>;
export const ConfirmHumanTaskSchema = Type.Object({
  commandId: TaskIdSchema, revision: Type.Integer({ minimum: 1 }),
}, { additionalProperties: false });
export type ConfirmHumanTask = Type.Static<typeof ConfirmHumanTaskSchema>;
export const CompleteTaskSchema = Type.Object({
  commandId: TaskIdSchema, revision: Type.Integer({ minimum: 1 }),
  summary: Type.String({ minLength: 1, maxLength: 3000 }),
}, { additionalProperties: false });
export type CompleteTask = Type.Static<typeof CompleteTaskSchema>;

export const TaskGroupSchema = Type.Object({
  groupId: TaskIdSchema, title: Title, projectId: NullableId, createdAt: Type.String(),
}, { additionalProperties: false });
export type TaskGroup = Type.Static<typeof TaskGroupSchema>;
export const CreateTaskGroupSchema = Type.Object({
  commandId: TaskIdSchema, title: Title, projectId: Type.Optional(NullableId),
}, { additionalProperties: false });
export type CreateTaskGroup = Type.Static<typeof CreateTaskGroupSchema>;

/** 面板状态将排队、失败与人工请求映射到实际展示列，筛选必须在分页前完成。 */
export const TaskViewStatusSchema = Type.Union([
  Type.Literal('idle'), Type.Literal('running'), Type.Literal('waiting'), Type.Literal('review'),
  Type.Literal('paused'), Type.Literal('done'), Type.Literal('cancelled'), Type.Literal('unfinished'),
]);
export type TaskViewStatus = Type.Static<typeof TaskViewStatusSchema>;
export function taskViewStatus(task: Pick<Task, 'status' | 'taskId'>, requests: readonly Pick<Type.Static<typeof HumanRequestSchema>, 'status' | 'taskId' | 'kind'>[] = []): Exclude<TaskViewStatus, 'unfinished'> {
  if (task.status === 'done' || task.status === 'cancelled') return task.status;
  const pending = requests.filter((request) => request.taskId === task.taskId && request.status === 'pending');
  if (pending.some((request) => request.kind === 'review')) return 'review';
  if (pending.length || task.status === 'failed' || task.status === 'recovery') return 'waiting';
  return task.status === 'queued' ? 'idle' : task.status;
}

export const TaskQuerySchema = Type.Object({
  humanOnly: Type.Optional(Type.Boolean()),
  ids: Type.Optional(Type.Array(TaskIdSchema, { minItems: 1, maxItems: 100, uniqueItems: true })),
  includeRelations: Type.Optional(Type.Boolean()),
  topLevel: Type.Optional(Type.Boolean()),
  parentCandidateFor: Type.Optional(TaskIdSchema), dependencyCandidateFor: Type.Optional(TaskIdSchema),
  excludeIds: Type.Optional(Type.Array(TaskIdSchema, { maxItems: 101, uniqueItems: true })),
  viewStatus: Type.Optional(TaskViewStatusSchema),
  sort: Type.Optional(Type.Union([Type.Literal('created'), Type.Literal('recent')])),
  projectId: Type.Optional(Type.Union([TaskIdSchema, Type.Literal('daily')])),
  status: Type.Optional(TaskStatusSchema),
  statuses: Type.Optional(Type.Array(TaskStatusSchema, { minItems: 1, maxItems: 10, uniqueItems: true })),
  query: Type.Optional(Type.String({ maxLength: 200 })),
  parentTaskId: Type.Optional(TaskIdSchema), dependencyId: Type.Optional(TaskIdSchema),
  groupId: Type.Optional(TaskIdSchema),
  /** 按执行智能体筛选；旧记录缺省按通用执行计入。 */
  agentId: Type.Optional(AgentIdSchema),
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000000 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
}, { additionalProperties: false });
export type TaskQuery = Type.Static<typeof TaskQuerySchema>;
export const TaskLinkSchema = Type.Pick(TaskSchema, ['taskId', 'title', 'status', 'revision']);
export const TaskRelationSummarySchema = Type.Object({
  parent: Type.Union([TaskLinkSchema, Type.Null()]),
  children: Type.Object({ total: Type.Integer({ minimum: 0 }), done: Type.Integer({ minimum: 0 }), cancelled: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
  // done 字段保留传输兼容，表示满足依赖的数量（review + done），不同于 children.done。
  dependencies: Type.Object({ total: Type.Integer({ minimum: 0 }), done: Type.Integer({ minimum: 0 }), firstUnmet: Type.Union([TaskLinkSchema, Type.Null()]) }, { additionalProperties: false }),
}, { additionalProperties: false });
export type TaskRelationSummary = Type.Static<typeof TaskRelationSummarySchema>;
export const TaskRelationsSchema = Type.Object({
  task: TaskSchema, summary: TaskRelationSummarySchema,
  ancestors: Type.Array(TaskSchema, { maxItems: 100 }),
  nextAncestorOffset: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  dependencies: Type.Array(TaskSchema, { maxItems: 100 }), missingDependencyIds: Dependencies,
  editReason: Type.Union([Type.String(), Type.Null()]), parentChangeReason: Type.Union([Type.String(), Type.Null()]),
}, { additionalProperties: false });
export type TaskRelations = Type.Static<typeof TaskRelationsSchema>;
export const TaskListSchema = Type.Object({
  relations: Type.Optional(Type.Record(TaskIdSchema, TaskRelationSummarySchema)),
  tasks: Type.Array(TaskSchema, { maxItems: 100 }), total: Type.Integer({ minimum: 0 }),
  nextOffset: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
}, { additionalProperties: false });
export type TaskList = Type.Static<typeof TaskListSchema>;
export const TaskEventSchema = Type.Object({
  eventId: Type.Integer({ minimum: 1 }), taskId: TaskIdSchema,
  commandId: TaskIdSchema, revision: Type.Integer({ minimum: 1 }),
  kind: Type.String({ minLength: 1, maxLength: 100 }),
  summary: Text, occurredAt: Type.String(),
  task: TaskSchema,
}, { additionalProperties: false });
export type TaskEvent = Type.Static<typeof TaskEventSchema>;
export const TaskReceiptSchema = Type.Object({
  commandId: TaskIdSchema, task: TaskSchema,
}, { additionalProperties: false });
export type TaskReceipt = Type.Static<typeof TaskReceiptSchema>;
export const DeleteTaskSchema = Type.Object({
  commandId: TaskIdSchema, revision: Type.Integer({ minimum: 1 }),
}, { additionalProperties: false });
export type DeleteTask = Type.Static<typeof DeleteTaskSchema>;
const ForceCancelScope = Type.Object({ count: Type.Integer({ minimum: 0 }), digest: Type.String({ pattern: '^[a-f0-9]{64}$' }) }, { additionalProperties: false });
export const ForceCancelTaskSchema = Type.Object({
  commandId: TaskIdSchema, revision: Type.Integer({ minimum: 1 }), scope: ForceCancelScope,
}, { additionalProperties: false });
export type ForceCancelTask = Type.Static<typeof ForceCancelTaskSchema>;
export const TaskControlSchema = Type.Object({
  commandId: TaskIdSchema, revision: Type.Integer({ minimum: 1 }),
  action: Type.Union([Type.Literal('start'), Type.Literal('pause'), Type.Literal('resume'), Type.Literal('cancel')]),
}, { additionalProperties: false });
export type TaskControl = Type.Static<typeof TaskControlSchema>;
export const TaskRunSchema = Type.Object({
  inputSnapshot: Type.Optional(TaskInputSnapshotSchema),
  /** 缺省表示历史原生隔离方式；新运行显式固定共用工作会话后端。 */
  executionMode: Type.Optional(Type.Union([Type.Literal('workspace'), Type.Literal('native-isolated')])),
  // 用户主动继续时重置任务树可用额度；历史运行与消耗保留，用检查点划分新一轮预算。
  budgetRenewal: Type.Optional(Type.Object({
    limit: TaskBudgetSchema, previousLimit: TaskBudgetSchema,
    used: Type.Object({ runs: Type.Integer({ minimum: 0 }), millis: Type.Integer({ minimum: 0 }), bytes: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
  }, { additionalProperties: false })),
  budgetStopReason: Type.Optional(Text),
  /** 请求计时从派发开始，独立目录准备时长不计入模型静默。 */
  requestStartedAt: Type.Optional(Type.String()),
  /** 任务层静默超时仅触发停止核对，不作为停止凭据。 */
  requestTimeout: Type.Optional(Type.Object({
    at: Type.String(), phase: Type.Union([Type.Literal('first-response'), Type.Literal('response-idle')]),
    idleMs: Type.Number({ minimum: 0 }),
  }, { additionalProperties: false })),
  /** 执行结束与资源停止分别记录，收尾失败不丢弃原失败。 */
  executionEndedAt: Type.Optional(Type.String()),
  executionError: Type.Optional(Text),
  cleanupError: Type.Optional(Text),
  finalizationError: Type.Optional(Text),
  redoRequested: Type.Optional(Type.Boolean()),
  lastTool: Type.Optional(Type.String({ maxLength: 200 })), lastToolAt: Type.Optional(Type.String()),
  lastActivityAt: Type.Optional(Type.String()),
  noProgressSince: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  artifactCandidate: Type.Optional(Type.Object({ commandId: TaskIdSchema, title: Type.String({ minLength: 1, maxLength: 200 }), path: Type.String({ minLength: 1, maxLength: 1024 }) }, { additionalProperties: false })),
  treeTasks: Type.Optional(Type.Array(TaskSchema)),
  childResults: Type.Optional(Type.Array(Type.Object({ taskId: TaskIdSchema, commandId: TaskIdSchema, title: Type.String({ minLength: 1, maxLength: 200 }), path: Type.String({ minLength: 1, maxLength: 1024 }) }, { additionalProperties: false }))),
  /** 本次运行启动时选定的执行智能体。 */
  agentId: Type.Optional(AgentIdSchema),
  rootTaskId: Type.Optional(TaskIdSchema), ownerPid: Type.Optional(Type.Integer({ minimum: 1 })),
  schedulerManaged: Type.Optional(Type.Boolean()), hasStarted: Type.Optional(Type.Boolean()),
  elapsedMs: Type.Optional(Type.Integer({ minimum: 0 })), outputBytes: Type.Optional(Type.Integer({ minimum: 0 })),
  startedAt: Type.Optional(Type.String()),
  cascadeCancelAt: Type.Optional(Type.String()),
  nativeLeaseFenced: Type.Optional(Type.Boolean()), nativePendingIds: Type.Optional(Type.Array(TaskIdSchema, { maxItems: 100 })),
  runId: TaskIdSchema, taskId: TaskIdSchema, sessionId: TaskIdSchema, commandId: TaskIdSchema,
  status: Type.Union([Type.Literal('preparing'), Type.Literal('running'), Type.Literal('stopping'), Type.Literal('settled'), Type.Literal('failed'), Type.Literal('paused'), Type.Literal('cancelled'), Type.Literal('recovery')]),
  stopIntent: Type.Union([Type.Literal('pause'), Type.Literal('cancel'), Type.Null()]),
  stopConfirmed: Type.Boolean(), ownerId: TaskIdSchema,
  directory: Type.Union([WorkingDirectorySchema, Type.Null()]),
  directoryIntent: Type.Optional(Type.Object({
    directory: WorkingDirectorySchema,
    baseline: Type.Union([Type.String({ maxLength: 200 }), Type.Null()]),
    branch: Type.Union([Type.String({ maxLength: 255 }), Type.Null()]),
  }, { additionalProperties: false })),
  baseline: Type.Union([Type.String({ maxLength: 200 }), Type.Null()]),
  projectId: NullableId, scope: Text, goal: Text,
  pendingToolIds: Type.Array(TaskIdSchema, { maxItems: 100 }),
  toolFailures: Type.Integer({ minimum: 0 }),
  lastEventCursor: Type.Optional(Type.Integer({ minimum: 0 })),
  runtimeSessionId: NullableId, runtimeEntryId: NullableId,
  reason: Text, createdAt: Type.String(), updatedAt: Type.String(),
}, { additionalProperties: false });
export type TaskRun = Type.Static<typeof TaskRunSchema>;
export const TaskDetailSchema = Type.Object({
  forceCancelScope: Type.Optional(ForceCancelScope),
  task: TaskSchema, events: Type.Array(TaskEventSchema, { maxItems: 100 }),
  children: Type.Array(TaskIdSchema, { maxItems: 100 }),
  nextEventBefore: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
  totalChildren: Type.Integer({ minimum: 0 }),
  runs: Type.Optional(Type.Array(TaskRunSchema, { maxItems: 100 })),
  requests: Type.Optional(Type.Array(HumanRequestSchema, { maxItems: 100 })),
  inputHistory: Type.Optional(Type.Array(Type.Pick(TaskRunSchema, ['runId', 'sessionId', 'createdAt', 'inputSnapshot']), { maxItems: 100 })),
  attachments: Type.Optional(Type.Array(TaskAttachmentSchema)),
  artifacts: Type.Optional(Type.Array(ArtifactVersionSchema, { maxItems: 100 })),
}, { additionalProperties: false });
export type TaskDetail = Type.Static<typeof TaskDetailSchema>;
