import { Type } from 'typebox';

export const SPEECH_SAMPLE_RATE = 16_000;
export const SPEECH_MAX_SECONDS = 180;
export const SPEECH_MAX_BYTES = 6 * 1024 * 1024;

export const SpeechStatusSchema = Type.Object({ available: Type.Boolean(), maxSeconds: Type.Integer(), maxBytes: Type.Integer() });
export type SpeechStatus = Type.Static<typeof SpeechStatusSchema>;

export const SpeechTranscriptionSchema = Type.Object({ text: Type.String() });
export type SpeechTranscription = Type.Static<typeof SpeechTranscriptionSchema>;

const providerId = Type.String({ minLength: 1, maxLength: 64, pattern: '^[a-z0-9-]+$' });
const revision = Type.Integer({ minimum: 0 });
export const SpeechSettingsSchema = Type.Object({
  revision, provider: providerId, enabled: Type.Boolean(), configured: Type.Boolean(),
  source: Type.Union([Type.Literal('settings'), Type.Literal('environment')]),
  providers: Type.Array(Type.Object({ id: providerId, label: Type.String() })),
}, { additionalProperties: false });
export type SpeechSettings = Type.Static<typeof SpeechSettingsSchema>;

export const SpeechKeySchema = Type.String({ minLength: 1, maxLength: 4096, pattern: '^[!-~]+$' });
export const UpdateSpeechSettingsSchema = Type.Object({
  revision, provider: providerId, enabled: Type.Boolean(),
  apiKey: Type.Optional(SpeechKeySchema), clearKey: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
export type UpdateSpeechSettings = Type.Static<typeof UpdateSpeechSettingsSchema>;
