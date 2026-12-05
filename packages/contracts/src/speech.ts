export const SPEECH_SAMPLE_RATE = 16_000;
export const SPEECH_MAX_SECONDS = 180;
export const SPEECH_MAX_BYTES = 6 * 1024 * 1024;

export interface SpeechStatus {
  available: boolean;
  maxSeconds: number;
  maxBytes: number;
}

export interface SpeechTranscription {
  text: string;
}
