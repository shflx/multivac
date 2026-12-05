import { SpeechSettingsSchema, SpeechStatusSchema, SpeechTranscriptionSchema, type UpdateSpeechSettings } from '@multivac/contracts';
import { fetchJson } from './assistant-api.js';

export const getSpeechSettings = () => fetchJson('/api/speech-settings', undefined, SpeechSettingsSchema);
export const saveSpeechSettings = (input: UpdateSpeechSettings) => fetchJson('/api/speech-settings', {
  method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
}, SpeechSettingsSchema);

export const getSpeechStatus = (signal: AbortSignal) => fetchJson('/api/speech/status', { signal }, SpeechStatusSchema);
export const transcribeSpeech = (wav: ArrayBuffer, signal: AbortSignal) => fetchJson('/api/speech/transcriptions', {
  method: 'POST', headers: { 'content-type': 'audio/wav' }, body: wav, signal,
}, SpeechTranscriptionSchema);
