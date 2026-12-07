import { SpeechSettingsSchema, SpeechStatusSchema, SpeechTranscriptionSchema, type UpdateSpeechSettings } from '@multivac/contracts';
import { requestJson, type JsonRequestErrors } from './http.js';

// 语音错误码不属于会话助手契约，直接展示服务端给出的说明。
const SPEECH_ERRORS: JsonRequestErrors = {
  unreadable: () => new Error('无法读取语音服务的响应。'),
  invalid: () => new Error('语音服务的响应格式无效。'),
  failed: (body, status) => {
    const error = (body as { error?: { message?: unknown } } | null)?.error;
    return new Error(typeof error?.message === 'string' && error.message ? error.message : `语音请求失败（${status}）。`);
  },
};

export const getSpeechSettings = () => requestJson('/api/speech-settings', SpeechSettingsSchema, undefined, SPEECH_ERRORS);
export const saveSpeechSettings = (input: UpdateSpeechSettings) => requestJson('/api/speech-settings', SpeechSettingsSchema, {
  method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
}, SPEECH_ERRORS);

export const getSpeechStatus = (signal: AbortSignal) => requestJson('/api/speech/status', SpeechStatusSchema, { signal }, SPEECH_ERRORS);
export const transcribeSpeech = (wav: ArrayBuffer, signal: AbortSignal) => requestJson('/api/speech/transcriptions', SpeechTranscriptionSchema, {
  method: 'POST', headers: { 'content-type': 'audio/wav' }, body: wav, signal,
}, SPEECH_ERRORS);
