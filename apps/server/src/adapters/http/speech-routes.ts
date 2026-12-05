import type { IncomingMessage, ServerResponse } from 'node:http';
import { SPEECH_MAX_BYTES } from '@multivac/contracts';
import { SpeechError, type TranscriptionService } from '../../modules/speech/transcription-service.js';

function audioTooLarge(): SpeechError {
  return new SpeechError(413, 'AUDIO_TOO_LARGE', '录音不能超过 6 MiB。');
}

function readAudio(request: IncomingMessage, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const cleanup = () => {
      request.off('data', onData).off('end', onEnd).off('error', onError);
      signal.removeEventListener('abort', onAbort);
    };
    const onEnd = () => { cleanup(); resolve(Buffer.concat(chunks, size)); };
    const onError = (error: unknown) => { cleanup(); request.pause(); reject(error); };
    const onAbort = () => onError(signal.reason);
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > SPEECH_MAX_BYTES) onError(audioTooLarge());
      else chunks.push(chunk);
    };
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener('abort', onAbort, { once: true });
    request.on('end', onEnd).on('error', onError).on('data', onData);
  });
}

export function createSpeechRequestHandler(service: TranscriptionService) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    if (path !== '/api/speech/status' && path !== '/api/speech/transcriptions') return false;
    const client = new AbortController();
    const onClose = () => client.abort();
    response.once('close', onClose);
    const send = (status: number, body: unknown) => {
      if (client.signal.aborted) return;
      // 拒绝尚未接收完的上传时关闭连接，避免继续读取录音。
      if (!request.readableEnded && request.method === 'POST') response.setHeader('connection', 'close');
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify(body));
    };
    try {
      if (path === '/api/speech/status' && request.method === 'GET') send(200, service.status());
      else if (path === '/api/speech/transcriptions' && request.method === 'POST') {
        if (request.headers['content-type']?.trim().toLowerCase() !== 'audio/wav') {
          throw new SpeechError(415, 'UNSUPPORTED_AUDIO', '请使用 audio/wav。');
        }
        if (Number(request.headers['content-length']) > SPEECH_MAX_BYTES) throw audioTooLarge();
        send(200, await service.transcribe(signal => readAudio(request, signal), client.signal));
      } else throw new SpeechError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
    } catch (error) {
      const failure = error instanceof SpeechError ? error : new SpeechError(500, 'SPEECH_ERROR', '语音请求失败。');
      send(failure.status, { error: { code: failure.code, message: failure.message } });
    } finally {
      response.off('close', onClose);
    }
    return true;
  };
}
