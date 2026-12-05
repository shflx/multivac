import type { IncomingMessage, ServerResponse } from 'node:http';
import { UpdateSpeechSettingsSchema } from '@multivac/contracts';
import { Check } from 'typebox/value';
import type { SpeechSettingsService } from '../../application/speech-settings-service.js';
import { SpeechError } from '../../modules/speech/transcription-service.js';
import { readJsonBody, RequestBodyTooLargeError } from './json-body.js';

export function createSpeechSettingsRequestHandler(settings: SpeechSettingsService) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    if (new URL(request.url ?? '/', 'http://localhost').pathname !== '/api/speech-settings') return false;
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify(body));
    };
    try {
      if (request.method === 'GET') send(200, settings.get());
      else if (request.method === 'PUT') {
        const contentType = request.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
        if (contentType !== 'application/json') throw new SpeechError(415, 'INVALID_REQUEST', '请使用 application/json。');
        const input = await readJsonBody(request, 16_000);
        if (!Check(UpdateSpeechSettingsSchema, input)) throw new SpeechError(400, 'INVALID_REQUEST', '语音配置格式无效。');
        send(200, settings.update(input));
      } else throw new SpeechError(405, 'METHOD_NOT_ALLOWED', '不支持的请求方法。');
    } catch (error) {
      const failure = error instanceof SpeechError ? error
        : error instanceof RequestBodyTooLargeError ? new SpeechError(413, 'INVALID_REQUEST', '语音配置请求过大。')
        : error instanceof SyntaxError ? new SpeechError(400, 'INVALID_REQUEST', '语音配置格式无效。')
        : new SpeechError(503, 'SPEECH_SETTINGS_ERROR', '无法读取或保存语音配置，请刷新核对。');
      send(failure.status, { error: { code: failure.code, message: failure.message } });
    }
    return true;
  };
}
