import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { SPEECH_MAX_BYTES, SPEECH_SAMPLE_RATE } from '@multivac/contracts';
import { createSpeechRequestHandler } from '../src/adapters/http/speech-routes.js';
import { allowsDevice as remoteRouteAllowed } from './fixtures/device-policy.js';
import { DeepSeekTranscriptionProvider } from '../src/adapters/speech/deepseek-transcription-provider.js';
import { createSpeechProvider } from '../src/bootstrap/speech-provider.js';
import { SpeechError, TranscriptionService } from '../src/modules/speech/transcription-service.js';
import { encodeWav, readWav } from '../src/modules/speech/wav.js';

const audio = (seconds: number) => encodeWav(Buffer.alloc(seconds * SPEECH_SAMPLE_RATE * 2));
const load = (wav: Buffer) => async () => wav;
const signal = () => new AbortController().signal;
const provider = (transcribe: () => Promise<string>) => ({ maxSeconds: 110, maxBytes: 8 * 1024 * 1024, formats: ['audio/wav'], transcribe });
const hasCode = (code: string) => (e: unknown) => e instanceof SpeechError && e.code === code;

test('拒绝格式错误、超过 180 秒或 6 MiB 的 WAV', async () => {
  const service = new TranscriptionService(() => provider(async () => assert.fail('不应转写')));
  const invalid = audio(1);
  invalid.writeUInt16LE(2, 22);
  await assert.rejects(service.transcribe(load(invalid), signal()), hasCode('INVALID_WAV'));
  await assert.rejects(service.transcribe(load(audio(181)), signal()), hasCode('AUDIO_TOO_LONG'));
  await assert.rejects(service.transcribe(load(Buffer.alloc(SPEECH_MAX_BYTES + 1)), signal()), hasCode('AUDIO_TOO_LARGE'));
});

test('150 秒按顺序分两段，切点靠近上限且保留所有采样', async () => {
  const wav = audio(150);
  wav.fill(0x7f, 44);
  wav.fill(0, 109 * SPEECH_SAMPLE_RATE * 2 + 44, 109 * SPEECH_SAMPLE_RATE * 2 + 44 + 1024);
  const chunks: Buffer[] = [];
  const service = new TranscriptionService(() => ({ ...provider(async () => ''), async transcribe(segment) {
    chunks.push(readWav(Buffer.from(segment))!);
    return chunks.length === 1 ? '前段' : 'last segment';
  } }));
  assert.deepEqual(await service.transcribe(load(wav), signal()), { text: '前段 last segment' });
  assert.equal(chunks.length, 2);
  assert.ok(Math.abs(chunks[0]!.length / (2 * SPEECH_SAMPLE_RATE) - 109) < 0.05);
  assert.deepEqual(Buffer.concat(chunks), readWav(wav));
});

test('取消阻止后续分段，同时只允许一个请求，超时释放占用', async () => {
  const controller = new AbortController();
  let calls = 0;
  const service = new TranscriptionService(() => ({ ...provider(async () => ''), async transcribe(_segment, { signal }) {
    calls++;
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  } }), 80);
  const pending = service.transcribe(load(audio(150)), controller.signal);
  await Promise.resolve();
  await assert.rejects(service.transcribe(load(audio(1)), signal()), hasCode('SPEECH_BUSY'));
  controller.abort();
  await assert.rejects(pending, hasCode('SPEECH_CANCELLED'));
  assert.equal(calls, 1);
  await assert.rejects(service.transcribe(load(audio(1)), signal()), hasCode('SPEECH_TIMEOUT'));
  assert.equal(calls, 2);
});

test('DeepSeek 使用独立认证、表单 file 字段和有界响应', async () => {
  const adapter = new DeepSeekTranscriptionProvider('fixture-speech-key', async (url, init) => {
    assert.equal(url, 'https://api.deepseek.com/v1/tools/asr');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-speech-key');
    const file = (init?.body as FormData).get('file');
    assert.ok(file instanceof Blob);
    assert.equal(file.type, 'audio/wav');
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), audio(1));
    return Response.json({ text: '你好' });
  });
  assert.equal(await adapter.transcribe(audio(1), { signal: signal() }), '你好');
  const oversized = new DeepSeekTranscriptionProvider('fixture-speech-key', async () => new Response('x'.repeat(257 * 1024)));
  await assert.rejects(oversized.transcribe(audio(1), { signal: signal() }), /响应超过上限/u);
  assert.equal(new TranscriptionService(() => createSpeechProvider({ MULTIVAC_WEB_PROVIDER: 'deepseek', MULTIVAC_WEB_API_KEY: 'web-key' })).status().available, false);
});

test('转写路由隐藏服务商错误，远程策略只放行状态与转写', async (t) => {
  const handler = createSpeechRequestHandler(new TranscriptionService(() => provider(async () => { throw new Error('secret upstream failure'); })));
  const server = createServer((req, res) => { void handler(req, res); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const result = await fetch(`http://127.0.0.1:${address.port}/api/speech/transcriptions`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: audio(1) });
  assert.equal(result.status, 502);
  assert.doesNotMatch(await result.text(), /secret upstream failure/u);
  assert.equal(remoteRouteAllowed('POST', '/api/speech/transcriptions'), true);
  assert.equal(remoteRouteAllowed('GET', '/api/speech/status'), true);
  assert.equal(remoteRouteAllowed('GET', '/api/speech-settings'), false);
});
