import { Type } from 'typebox';
import { COORDINATOR_THINKING_LEVELS } from './coordinator-runtime.js';

export const MODEL_SETTINGS_BODY_LIMIT_BYTES = 32 * 1024;
export const MODEL_PROFILE_ID_MAX_LENGTH = 128;
export const MODEL_CONTEXT_WINDOW_MAX = 100_000_000;
export const ModelContextWindowSchema = Type.Integer({ minimum: 1, maximum: MODEL_CONTEXT_WINDOW_MAX });
export const MODEL_SETTINGS_COMMAND_ID_MAX_LENGTH = 128;

const NonEmptyString = Type.String({ minLength: 1 });
const ProfileId = Type.String({
  minLength: 1,
  maxLength: MODEL_PROFILE_ID_MAX_LENGTH,
  pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]*$',
});
const CommandId = Type.String({
  minLength: 1,
  maxLength: MODEL_SETTINGS_COMMAND_ID_MAX_LENGTH,
  pattern: '^[A-Za-z0-9._:-]+$',
});
const ProviderId = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]*$',
});

export const ModelProtocolSchema = Type.Union([
  Type.Literal('openai-completions'),
  Type.Literal('openai-responses'),
  Type.Literal('anthropic-messages'),
  Type.Literal('google-generative-ai'),
]);
export type ModelProtocol = Type.Static<typeof ModelProtocolSchema>;

/**
 * 推理和图片输入能力：auto 按 Pi 目录判断；enabled / disabled 为手动设置，覆盖目录中的能力。
 */
export const ModelCapabilityModeSchema = Type.Union([
  Type.Literal('auto'),
  Type.Literal('enabled'),
  Type.Literal('disabled'),
]);
export type ModelCapabilityMode = Type.Static<typeof ModelCapabilityModeSchema>;

/** 手动设置的能力；auto 返回 undefined，由 Pi 目录决定。 */
export function modelCapabilityOverride(mode: ModelCapabilityMode | undefined): boolean | undefined {
  if (mode === 'enabled') return true;
  if (mode === 'disabled') return false;
  return undefined;
}

export const ModelProfileInputSchema = Type.Object(
  {
    profileId: ProfileId,
    displayName: Type.String({ minLength: 1, maxLength: 160 }),
    provider: ProviderId,
    modelId: Type.String({ minLength: 1, maxLength: 256 }),
    protocol: ModelProtocolSchema,
    endpoint: Type.Union([
      Type.String({ minLength: 1, maxLength: 2_048 }),
      Type.Null(),
    ]),
    /** 缺省视为 auto；旧版配置文件没有该字段。 */
    reasoning: Type.Optional(ModelCapabilityModeSchema),
    nativeWebSearch: Type.Optional(Type.Boolean()),
    imageInput: Type.Optional(ModelCapabilityModeSchema),
    /** 未设置时沿用原有会话初始化或切换行为。 */
    defaultThinkingLevel: Type.Optional(Type.Enum(COORDINATOR_THINKING_LEVELS)),
    /** 缺省沿用 Pi 目录或默认窗口；仅受控模型配置使用。 */
    contextWindow: Type.Optional(ModelContextWindowSchema),
  },
  { additionalProperties: false },
);
export type ModelProfileInput = Type.Static<typeof ModelProfileInputSchema>;

export const ModelCapabilitiesSchema = Type.Object(
  {
    nativeWebSearch: Type.Optional(Type.Boolean()),
    source: Type.Union([
      Type.Literal('pi-catalog'),
      Type.Literal('pi-default'),
    ]),
    input: Type.Array(Type.Union([Type.Literal('text'), Type.Literal('image')])),
    contextWindow: Type.Integer({ minimum: 1 }),
    /** 手动覆盖时提供未覆盖的 Pi 窗口，供编辑表单说明清除后的值。 */
    defaultContextWindow: Type.Optional(Type.Integer({ minimum: 1 })),
    maxOutputTokens: Type.Integer({ minimum: 1 }),
    reasoning: Type.Boolean(),
    /**
     * Pi 为该模型公开的推理等级，与会话中可选的等级同一来源（Pi 按 reasoning 与 thinkingLevelMap 给出），
     * 手动设置的推理能力已计入；不支持推理时只有 off。缺省表示服务端没有给出（旧版本），界面不显示等级。
     */
    thinkingLevels: Type.Optional(Type.Array(Type.Enum(COORDINATOR_THINKING_LEVELS), { uniqueItems: true })),
  },
  { additionalProperties: false },
);
export type ModelCapabilities = Type.Static<typeof ModelCapabilitiesSchema>;

export const ModelProfileSchema = Type.Object(
  {
    profileId: ProfileId,
    displayName: Type.String({ minLength: 1, maxLength: 160 }),
    provider: ProviderId,
    modelId: Type.String({ minLength: 1, maxLength: 256 }),
    protocol: ModelProtocolSchema,
    endpoint: Type.Union([
      Type.String({ minLength: 1, maxLength: 2_048 }),
      Type.Null(),
    ]),
    reasoning: ModelCapabilityModeSchema,
    nativeWebSearch: Type.Optional(Type.Boolean()),
    imageInput: Type.Optional(ModelCapabilityModeSchema),
    defaultThinkingLevel: Type.Optional(Type.Enum(COORDINATOR_THINKING_LEVELS)),
    /** 缺省沿用 Pi 目录或默认窗口；仅受控模型配置使用。 */
    contextWindow: Type.Optional(ModelContextWindowSchema),
    /** 生效后的能力；已计入推理和图片输入覆盖。 */
    capabilities: Type.Union([ModelCapabilitiesSchema, Type.Null()]),
  },
  { additionalProperties: false },
);
export type ModelProfile = Type.Static<typeof ModelProfileSchema>;

export const ModelAvailabilityReasonSchema = Type.Union([
  Type.Literal('CONFIGURATION_INVALID'),
  Type.Literal('MODEL_NOT_FOUND'),
  Type.Literal('AUTH_MISSING'),
  Type.Literal('MODEL_UNAVAILABLE'),
  Type.Literal('RUNTIME_ERROR'),
]);
export type ModelAvailabilityReason = Type.Static<typeof ModelAvailabilityReasonSchema>;

export const ModelAvailabilitySchema = Type.Object(
  {
    profileId: ProfileId,
    authenticated: Type.Boolean(),
    available: Type.Boolean(),
    authenticationType: Type.Union([
      Type.Literal('api_key'),
      Type.Literal('oauth'),
      Type.Null(),
    ]),
    reason: Type.Union([ModelAvailabilityReasonSchema, Type.Null()]),
    message: Type.Union([NonEmptyString, Type.Null()]),
  },
  { additionalProperties: false },
);
export type ModelAvailability = Type.Static<typeof ModelAvailabilitySchema>;

export const ModelSettingsSnapshotSchema = Type.Object(
  {
    revision: Type.Integer({ minimum: 0 }),
    profiles: Type.Array(ModelProfileSchema),
    defaultProfileId: Type.Union([ProfileId, Type.Null()]),
    availability: Type.Array(ModelAvailabilitySchema),
  },
  { additionalProperties: false },
);
export type ModelSettingsSnapshot = Type.Static<typeof ModelSettingsSnapshotSchema>;

export const SaveModelSettingsSchema = Type.Object(
  {
    commandId: CommandId,
    revision: Type.Integer({ minimum: 0 }),
    profile: ModelProfileInputSchema,
  },
  { additionalProperties: false },
);
export type SaveModelSettings = Type.Static<typeof SaveModelSettingsSchema>;

export const SetDefaultModelSchema = Type.Object(
  {
    commandId: CommandId,
    revision: Type.Integer({ minimum: 0 }),
    profileId: ProfileId,
  },
  { additionalProperties: false },
);
export type SetDefaultModel = Type.Static<typeof SetDefaultModelSchema>;

export const DeleteModelProfileSchema = Type.Object(
  {
    commandId: CommandId,
    revision: Type.Integer({ minimum: 0 }),
    profileId: ProfileId,
  },
  { additionalProperties: false },
);
export type DeleteModelProfile = Type.Static<typeof DeleteModelProfileSchema>;

export const MODEL_SETTINGS_API_ERROR_CODES = [
  'INVALID_REQUEST',
  'BODY_TOO_LARGE',
  'MODEL_SETTINGS_CONFLICT',
  'MODEL_SETTINGS_COMMAND_ID_CONFLICT',
  'MODEL_SETTINGS_CANDIDATE_INVALID',
  'DEFAULT_MODEL_UNAVAILABLE',
  'MODEL_SETTINGS_UNAVAILABLE',
  'RESULT_UNKNOWN',
  'HOST_NOT_ALLOWED',
  'ORIGIN_NOT_ALLOWED',
  'NOT_FOUND',
  'INTERNAL_ERROR',
] as const;

export type ModelSettingsApiErrorCode = (typeof MODEL_SETTINGS_API_ERROR_CODES)[number];

export const ModelSettingsApiErrorCodeSchema = Type.Union(
  MODEL_SETTINGS_API_ERROR_CODES.map((code) => Type.Literal(code)),
);

export const ModelSettingsApiErrorResponseSchema = Type.Object(
  {
    error: Type.Object(
      {
        code: ModelSettingsApiErrorCodeSchema,
        message: NonEmptyString,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
export interface ModelSettingsApiErrorResponse {
  error: {
    code: ModelSettingsApiErrorCode;
    message: string;
  };
}
