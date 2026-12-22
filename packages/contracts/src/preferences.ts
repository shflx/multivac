import { Type } from 'typebox';
import { AgentIdSchema } from './agent.js';
import { MODEL_PROFILE_ID_MAX_LENGTH } from './model-settings.js';
import { TerminalCommandPresetsSchema } from './terminal.js';

/**
 * 偏好：对所有项目与默认工作区生效的全局规则，保存在服务端。
 *
 * 包含会话范围、临时目录保留时长、任务执行时长、执行诊断与每日一句开关。会话归档后临时目录里的文件保留多少天再移到废纸篓（null 表示从不清理）；
 * 工作会话按轮固定额度；任务树时长仅用于新建任务和用户主动继续时补充额度。
 * 执行诊断默认开启，修改即时生效，只改变观测，不改变模型和任务执行。
 * Multivac 工作目录与项目目录（托管或挂载）永不自动清理，不受它们影响。
 */
export const TEMP_RETENTION_DAY_OPTIONS = [7, 30, 90] as const;
export const DEFAULT_TEMP_RETENTION_DAYS = 30;
export const PREFERENCES_BODY_LIMIT_BYTES = 32 * 1024;

/**
 * 任务树共享的执行时长：默认 6 小时，可在偏好里按档位调整。
 * 运行次数与输出字节沿用固定默认值，不随偏好变化。
 */
export const TASK_BUDGET_MILLIS_OPTIONS = [30 * 60_000, 2 * 3_600_000, 6 * 3_600_000, 24 * 3_600_000] as const;
export const DEFAULT_TASK_BUDGET_MILLIS = 6 * 3_600_000;
export const TaskBudgetMillisSchema = Type.Union([
  Type.Literal(30 * 60_000), Type.Literal(2 * 3_600_000), Type.Literal(6 * 3_600_000), Type.Literal(24 * 3_600_000),
]);
export type TaskBudgetMillis = Type.Static<typeof TaskBudgetMillisSchema>;

export const WORK_TURN_MILLIS_OPTIONS = [1_800_000, 7_200_000, 21_600_000, 86_400_000] as const;
export const WORK_TURN_OUTPUT_OPTIONS = [4_194_304, 16_777_216, 67_108_864] as const;
export const WorkTurnMillisSchema = Type.Union([
  Type.Literal(WORK_TURN_MILLIS_OPTIONS[0]), Type.Literal(WORK_TURN_MILLIS_OPTIONS[1]), Type.Literal(WORK_TURN_MILLIS_OPTIONS[2]), Type.Literal(WORK_TURN_MILLIS_OPTIONS[3]),
]);
export const WorkTurnOutputBytesSchema = Type.Union([
  Type.Literal(WORK_TURN_OUTPUT_OPTIONS[0]), Type.Literal(WORK_TURN_OUTPUT_OPTIONS[1]), Type.Literal(WORK_TURN_OUTPUT_OPTIONS[2]),
]);
export const DEFAULT_WORK_TURN_MILLIS = 21_600_000;
export const DEFAULT_WORK_TURN_OUTPUT_BYTES = 16_777_216;

export const TempRetentionDaysSchema = Type.Union([
  Type.Literal(7),
  Type.Literal(30),
  Type.Literal(90),
  Type.Null(),
]);
/** 临时目录保留天数；null 为从不清理。 */
export type TempRetentionDays = Type.Static<typeof TempRetentionDaysSchema>;

/** 会话进展摘要所用的模型配置 profileId；null 表示跟随当前会话模型。 */
export const SessionSummaryModelProfileIdSchema = Type.Union([
  Type.String({
    minLength: 1,
    maxLength: MODEL_PROFILE_ID_MAX_LENGTH,
    pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]*$',
  }),
  Type.Null(),
]);
export type SessionSummaryModelProfileId = Type.Static<typeof SessionSummaryModelProfileIdSchema>;

export const DefaultTaskAgentIdSchema = Type.Union([AgentIdSchema, Type.Null()]);

export const PreferencesSchema = Type.Object(
  {
    /** 会话归档（或归入项目后留下的临时目录）之后，临时目录保留的天数；到期移到废纸篓。 */
    tempRetentionDays: TempRetentionDaysSchema,
    recentDays: Type.Optional(Type.Union([Type.Literal(0), Type.Literal(1), Type.Literal(3), Type.Literal(7), Type.Literal(14)])),
    workTurnMillis: Type.Optional(WorkTurnMillisSchema),
    workTurnOutputBytes: Type.Optional(WorkTurnOutputBytesSchema),
    taskBudgetMillis: Type.Optional(TaskBudgetMillisSchema),
    /** 全局执行诊断开关；缺失时沿用默认开启，修改后立即生效。 */
    executionDiagnosticsEnabled: Type.Optional(Type.Boolean()),
    /** 顶栏每日一句；旧记录缺失时默认关闭。 */
    showDailyQuote: Type.Optional(Type.Boolean()),
    /** 工具审核模型必须显式选择，null 或缺失时由用户审核。 */
    toolReviewModelProfileId: Type.Optional(SessionSummaryModelProfileIdSchema),
    /** 会话进展摘要所用的模型配置 ID；null 或缺失时跟随当前会话模型。 */
    sessionSummaryModelProfileId: Type.Optional(SessionSummaryModelProfileIdSchema),
    defaultTaskAgentId: Type.Optional(DefaultTaskAgentIdSchema),
    /** 仅保存自定义命令预设，不保存终端输入或输出。 */
    terminalCommandPresets: Type.Optional(TerminalCommandPresetsSchema),
  },
  { additionalProperties: false },
);
export type Preferences = Type.Static<typeof PreferencesSchema>;

export const DEFAULT_PREFERENCES: Preferences = {
  tempRetentionDays: DEFAULT_TEMP_RETENTION_DAYS,
  workTurnMillis: DEFAULT_WORK_TURN_MILLIS,
  workTurnOutputBytes: DEFAULT_WORK_TURN_OUTPUT_BYTES,
  taskBudgetMillis: DEFAULT_TASK_BUDGET_MILLIS,
  executionDiagnosticsEnabled: true,
  showDailyQuote: false,
  toolReviewModelProfileId: null,
  sessionSummaryModelProfileId: null,
  defaultTaskAgentId: null,
};

/** 更新偏好：只改给出的字段，至少给出一项。 */
export const UpdatePreferencesSchema = Type.Object(
  {
    tempRetentionDays: Type.Optional(TempRetentionDaysSchema),
    recentDays: Type.Optional(Type.Union([Type.Literal(0), Type.Literal(1), Type.Literal(3), Type.Literal(7), Type.Literal(14)])),
    workTurnMillis: Type.Optional(WorkTurnMillisSchema),
    workTurnOutputBytes: Type.Optional(WorkTurnOutputBytesSchema),
    taskBudgetMillis: Type.Optional(TaskBudgetMillisSchema),
    executionDiagnosticsEnabled: Type.Optional(Type.Boolean()),
    showDailyQuote: Type.Optional(Type.Boolean()),
    toolReviewModelProfileId: Type.Optional(SessionSummaryModelProfileIdSchema),
    sessionSummaryModelProfileId: Type.Optional(SessionSummaryModelProfileIdSchema),
    defaultTaskAgentId: Type.Optional(DefaultTaskAgentIdSchema),
    terminalCommandPresets: Type.Optional(TerminalCommandPresetsSchema),
  },
  { additionalProperties: false, minProperties: 1 },
);
export type UpdatePreferences = Type.Static<typeof UpdatePreferencesSchema>;

export const PreferencesResponseSchema = Type.Object(
  { preferences: PreferencesSchema },
  { additionalProperties: false },
);
export type PreferencesResponse = Type.Static<typeof PreferencesResponseSchema>;

/**
 * 临时目录的总占用（工作文件根目录下 `sessions/` 中的全部内容，含归档后等待清理的与归入项目后留下的）。
 * 由服务端遍历计算：不跟随符号链接，硬链接只计一次；条目过多时停止并标记为不完整。
 */
export const TempDirectoryUsageSchema = Type.Object(
  {
    /** `sessions/` 下第一层的临时目录数。 */
    directories: Type.Integer({ minimum: 0 }),
    /** 其中文件的字节数之和（符号链接只计链接本身）。 */
    bytes: Type.Integer({ minimum: 0 }),
    /** 条目超过遍历上限时为 true，此时数值只是已统计部分。 */
    truncated: Type.Boolean(),
    measuredAt: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);
export type TempDirectoryUsage = Type.Static<typeof TempDirectoryUsageSchema>;
