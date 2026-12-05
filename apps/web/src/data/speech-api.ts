import { SpeechSettingsSchema, type UpdateSpeechSettings } from '@multivac/contracts';
import { fetchJson } from './assistant-api.js';

export const getSpeechSettings = () => fetchJson('/api/speech-settings', undefined, SpeechSettingsSchema);
export const saveSpeechSettings = (input: UpdateSpeechSettings) => fetchJson('/api/speech-settings', {
  method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
}, SpeechSettingsSchema);
