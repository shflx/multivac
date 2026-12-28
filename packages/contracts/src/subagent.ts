import { ProjectIdSchema, PROJECT_NAME_MAX_LENGTH } from './project.js';
import { Type } from 'typebox';
import { AgentIdSchema, AgentSchema, AssistantExecutorSchema } from './agent.js';

export const SUBAGENT_MAX_CONCURRENT = 5;
export const SUBAGENT_SUMMARY_MAX_LENGTH = 8000;
export const SubagentModeSchema = Type.Union([Type.Literal('read'), Type.Literal('write'), Type.Literal('execute')]);
export type SubagentMode = Type.Static<typeof SubagentModeSchema>;
export const DelegateToSubagentSchema = Type.Object({
  agentId: AgentIdSchema,
  mode: SubagentModeSchema,
  goal: Type.String({ minLength: 1, maxLength: 8000 }),
  context: Type.String({ maxLength: 16000 }),
  deliverable: Type.String({ minLength: 1, maxLength: 4000 }),
  reason: Type.String({ minLength: 1, maxLength: 1000 }),
  // 允许空数组：部分 Responses 网关按 strict 处理工具声明，会让模型必填所有字段；只读委派此时须能传 []，是否非空按 mode 在服务端校验。
  writeScope: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), { maxItems: 50,
    description: 'mode=read 传 [] 或省略；mode=write/execute 列出允许写入的路径，至少一项。' })),
}, { additionalProperties: false });
export type DelegateToSubagent = Type.Static<typeof DelegateToSubagentSchema>;
export const CoordinatorDelegationSchema = Type.Object({
  ...DelegateToSubagentSchema.properties,
  projectId: Type.Optional(Type.Union([ProjectIdSchema, Type.Null()])),
  agentId: Type.Optional(Type.Union([AgentIdSchema, Type.Null()])),
}, { additionalProperties: false });
export type CoordinatorDelegation = Type.Static<typeof CoordinatorDelegationSchema>;
export const SubagentStatusSchema = Type.Union([
  Type.Literal('preparing'), Type.Literal('running'), Type.Literal('stopping'),
  Type.Literal('succeeded'), Type.Literal('failed'), Type.Literal('cancelled'),
  Type.Literal('exhausted'), Type.Literal('interrupted'), Type.Literal('reconcile'),
]);
export type SubagentStatus = Type.Static<typeof SubagentStatusSchema>;

/** 公共运行事实；模型配置和完整上下文保存在私有执行记录，不进入父级工具回执。 */
export const SubagentRunSchema = Type.Object({
  id: Type.String(), sessionId: Type.String(), parentSessionId: Type.String(), parentCommandId: Type.String(),
  depth: Type.Optional(Type.Union([Type.Literal(1), Type.Literal(2)])),
  rootSessionId: Type.Optional(Type.String()), rootCommandId: Type.Optional(Type.String()),
  parentToolCallId: Type.String(), batchId: Type.Optional(Type.String()), taskId: Type.Union([Type.String(), Type.Null()]), taskRunId: Type.Union([Type.String(), Type.Null()]),
  targetProject: Type.Optional(Type.Object({ projectId: ProjectIdSchema, name: Type.String({ minLength: 1, maxLength: PROJECT_NAME_MAX_LENGTH }) }, { additionalProperties: false })),
  agent: AgentSchema, executor: Type.Union([AssistantExecutorSchema, Type.Null()]),
  mode: SubagentModeSchema, title: Type.Optional(Type.String({ maxLength: 80 })), goal: Type.String(), deliverable: Type.String(), reason: Type.String(),
  writeScope: Type.Array(Type.String()), status: SubagentStatusSchema,
  summary: Type.String({ maxLength: SUBAGENT_SUMMARY_MAX_LENGTH }), summaryTruncated: Type.Boolean(),
  outputBytes: Type.Integer({ minimum: 0 }), elapsedMs: Type.Integer({ minimum: 0 }), toolCalls: Type.Integer({ minimum: 0 }),
  totalTokens: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]), currentStep: Type.Union([Type.String(), Type.Null()]),
  changedFiles: Type.Array(Type.String()), commitHashes: Type.Array(Type.String()),
  maxMillis: Type.Integer({ minimum: 1 }), maxOutputBytes: Type.Integer({ minimum: 1 }),
  stopConfirmed: Type.Boolean(), createdAt: Type.String(), startedAt: Type.Union([Type.String(), Type.Null()]),
  endedAt: Type.Union([Type.String(), Type.Null()]),
}, { additionalProperties: false });
export type SubagentRun = Type.Static<typeof SubagentRunSchema>;

export const SubagentProcessEntrySchema = Type.Object({
  id: Type.String(), role: Type.Union([Type.Literal('user'), Type.Literal('assistant'), Type.Literal('thinking'), Type.Literal('tool')]),
  text: Type.String(), toolName: Type.Optional(Type.String()), toolCallId: Type.Optional(Type.String()),
  phase: Type.Optional(Type.Union([Type.Literal('input'), Type.Literal('output')])),
}, { additionalProperties: false });
export type SubagentProcessEntry = Type.Static<typeof SubagentProcessEntrySchema>;
export const SubagentListItemSchema = Type.Object({ ...SubagentRunSchema.properties, parentTitle: Type.String() }, { additionalProperties: false });
export type SubagentListItem = Type.Static<typeof SubagentListItemSchema>;
export const SubagentPageSchema = Type.Object({ items: Type.Array(SubagentListItemSchema), total: Type.Integer({ minimum: 0 }),
  nextOffset: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
}, { additionalProperties: false });
export type SubagentPage = Type.Static<typeof SubagentPageSchema>;
export const SubagentProcessPageSchema = Type.Object({ items: Type.Array(SubagentProcessEntrySchema), total: Type.Integer({ minimum: 0 }),
  nextOffset: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]), available: Type.Boolean(),
}, { additionalProperties: false });
export type SubagentProcessPage = Type.Static<typeof SubagentProcessPageSchema>;
