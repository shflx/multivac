import type { TranscriptionProvider } from '../../modules/speech/transcription-provider.js';

const RESPONSE_MAX_BYTES = 256 * 1024;

export class DeepSeekTranscriptionProvider implements TranscriptionProvider {
  readonly maxSeconds = 110;
  readonly maxBytes = 8 * 1024 * 1024;
  readonly formats = ['audio/wav'];
  readonly #key: string;

  constructor(key: string, private readonly fetcher: typeof fetch = fetch) { this.#key = key; }

  async transcribe(audio: Uint8Array<ArrayBuffer>, { signal }: { signal: AbortSignal }): Promise<string> {
    const body = new FormData();
    body.set('file', new Blob([audio], { type: 'audio/wav' }), 'speech.wav');
    const response = await this.fetcher('https://api.deepseek.com/v1/tools/asr', {
      method: 'POST', headers: { authorization: `Bearer ${this.#key}` }, body, signal, redirect: 'error',
    });
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > RESPONSE_MAX_BYTES) {
      void response.body?.cancel().catch(() => {});
      throw new Error('DeepSeek ASR 请求失败。');
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let json = '';
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > RESPONSE_MAX_BYTES) throw new Error('DeepSeek ASR 响应超过上限。');
        json += decoder.decode(value, { stream: true });
      }
    } finally {
      void reader.cancel().catch(() => {});
    }
    const reply = JSON.parse(json + decoder.decode()) as { text?: unknown } | null;
    if (typeof reply?.text !== 'string' || reply.text.includes(this.#key)) throw new Error('DeepSeek ASR 响应无效。');
    return reply.text;
  }
}
