import { SPEECH_MAX_BYTES, SPEECH_MAX_SECONDS, SPEECH_SAMPLE_RATE, type SpeechStatus, type SpeechTranscription } from '@multivac/contracts';
import type { TranscriptionProvider } from './transcription-provider.js';
import { encodeWav, quietCut, readWav, WAV_HEADER_BYTES } from './wav.js';

export class SpeechError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export class TranscriptionService {
  private busy = false;

  constructor(private readonly resolveProvider: () => TranscriptionProvider | undefined, private readonly timeoutMs = 180_000) {}

  status(): SpeechStatus {
    return { available: !!this.resolveProvider(), maxSeconds: SPEECH_MAX_SECONDS, maxBytes: SPEECH_MAX_BYTES };
  }

  async transcribe(load: (signal: AbortSignal) => Promise<Buffer>, clientSignal: AbortSignal): Promise<SpeechTranscription> {
    const provider = this.resolveProvider();
    if (!provider) throw new SpeechError(503, 'SPEECH_UNAVAILABLE', '语音输入未启用。');
    if (this.busy) throw new SpeechError(429, 'SPEECH_BUSY', '正在处理另一段录音，请稍后再试。');
    this.busy = true;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), this.timeoutMs);
    const signal = AbortSignal.any([clientSignal, timeout.signal]);
    try {
      signal.throwIfAborted();
      const audio = await load(signal);
      if (audio.length > SPEECH_MAX_BYTES) throw new SpeechError(413, 'AUDIO_TOO_LARGE', '录音不能超过 6 MiB。');
      const pcm = readWav(audio);
      if (!pcm) throw new SpeechError(400, 'INVALID_WAV', '录音必须是 16 kHz 单声道 16 位 PCM WAV。');
      if (pcm.length > SPEECH_MAX_SECONDS * SPEECH_SAMPLE_RATE * 2) {
        throw new SpeechError(413, 'AUDIO_TOO_LONG', '录音不能超过三分钟。');
      }
      const maxSamples = Math.floor(Math.min(provider.maxSeconds * SPEECH_SAMPLE_RATE, (provider.maxBytes - WAV_HEADER_BYTES) / 2));
      if (!provider.formats.includes('audio/wav') || !Number.isSafeInteger(maxSamples) || maxSamples < 1) {
        throw new SpeechError(503, 'SPEECH_UNAVAILABLE', '语音服务商不支持当前录音格式。');
      }
      const segments: string[] = [];
      for (let start = 0; start < pcm.length;) {
        signal.throwIfAborted();
        const limit = Math.min(pcm.length, start + 2 * maxSamples);
        const end = limit === pcm.length ? limit : quietCut(pcm, start, limit);
        const segment = encodeWav(pcm.subarray(start, end));
        let text: string;
        try {
          text = await provider.transcribe(segment, { signal });
        } catch {
          throw new SpeechError(502, 'SPEECH_PROVIDER_ERROR', '语音转写失败，请稍后再试。');
        }
        signal.throwIfAborted();
        if (text.trim()) segments.push(text.trim());
        start = end;
      }
      return { text: segments.join(' ') };
    } catch (error) {
      if (clientSignal.aborted) throw new SpeechError(499, 'SPEECH_CANCELLED', '语音转写已取消。');
      if (timeout.signal.aborted) throw new SpeechError(504, 'SPEECH_TIMEOUT', '语音转写超时，请重试。');
      throw error;
    } finally {
      clearTimeout(timer);
      this.busy = false;
    }
  }
}
