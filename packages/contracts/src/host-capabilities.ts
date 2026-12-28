import { Type, type Static } from 'typebox';

export const HOST_CAPABILITIES = ['workspace', 'storage', 'bash', 'ports', 'mcpStdio', 'gitRead', 'gitCommit', 'skill', 'terminal', 'fileManager'] as const;
const HostCapabilitySchema = Type.Object({
  id: Type.Enum(HOST_CAPABILITIES),
  label: Type.String({ minLength: 1, maxLength: 80 }),
  available: Type.Boolean(),
  reason: Type.Union([Type.String({ maxLength: 240 }), Type.Null()]),
  suggestion: Type.Union([Type.String({ maxLength: 240 }), Type.Null()]),
}, { additionalProperties: false });

/** 只描述宿主的执行条件，不包含凭据、路径、探测输出或对某个项目的操作授权。 */
export const HostCapabilitiesSchema = Type.Object({
  version: Type.Literal(1),
  platform: Type.Enum(['Linux', 'Windows', 'macOS', 'other']),
  arch: Type.String({ maxLength: 24 }),
  capabilities: Type.Array(HostCapabilitySchema, { minItems: HOST_CAPABILITIES.length, maxItems: HOST_CAPABILITIES.length }),
}, { additionalProperties: false });

export type HostCapability = Static<typeof HostCapabilitySchema>;
export type HostCapabilities = Static<typeof HostCapabilitiesSchema>;
