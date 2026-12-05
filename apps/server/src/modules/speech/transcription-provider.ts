export interface TranscriptionProvider {
  readonly maxSeconds: number;
  readonly maxBytes: number;
  readonly formats: readonly string[];
  transcribe(audio: Uint8Array<ArrayBuffer>, options: { signal: AbortSignal }): Promise<string>;
}
