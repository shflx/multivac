import { DeepSeekTranscriptionProvider } from '../adapters/speech/deepseek-transcription-provider.js';
import type { TranscriptionProvider } from '../modules/speech/transcription-provider.js';

const factories: ReadonlyMap<string, { label: string; create: (key: string) => TranscriptionProvider }> = new Map([
  ['deepseek', { label: 'DeepSeek', create: key => new DeepSeekTranscriptionProvider(key) }],
]);

export const speechProviders = [...factories].map(([id, { label }]) => ({ id, label }));

export function validSpeechKey(key: string): boolean {
  return /^[\x21-\x7e]{1,4096}$/u.test(key);
}

export function createNamedSpeechProvider(name: string, key: string): TranscriptionProvider | undefined {
  return validSpeechKey(key) ? factories.get(name)?.create(key) : undefined;
}

export function createSpeechProvider(environment: NodeJS.ProcessEnv): TranscriptionProvider | undefined {
  return createNamedSpeechProvider(environment.MULTIVAC_SPEECH_PROVIDER?.trim() || 'deepseek', environment.MULTIVAC_SPEECH_API_KEY?.trim() ?? '');
}
