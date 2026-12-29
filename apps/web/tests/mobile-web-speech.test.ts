import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeMobileBridge } from '../../../packages/contracts/tests/mobile-fakes.js';
import { transcribeSpeech } from '../src/data/speech-api.js';
import { recordNativeSpeech } from '../src/features/speech/native-speech.js';

for (const mode of ['手动停止', '达到上限']) {
  test(`${mode}：同一轮只封口一次，按字节拼接并提交 WAV`, async t => {
    const wav = Buffer.alloc(48 * 1024 + 2, 0xfe);
    wav.write('RIFF');
    wav.write('WAVEfmt ', 8);
    wav.write('data', 36);
    let run = '';
    let stops = 0;
    const offsets: number[] = [];
    const discarded: string[] = [];
    const { bridge, emit } = fakeMobileBridge('device', {
      async start(input) {
        run = input.run;
        assert.match(run, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
        assert.equal(input.maxSeconds, 180);
      },
      async stop(input) {
        assert.equal(input.run, run);
        stops++;
        return { bytes: wav.length };
      },
      async read(input) {
        assert.equal(input.run, run);
        offsets.push(input.offset);
        const part = wav.subarray(input.offset, input.offset + 48 * 1024);
        return { base64: part.toString('base64'), eof: input.offset + part.length === wav.length };
      },
      async discard(input) { discarded.push(input.run); },
    });
    const { signal } = new AbortController();
    let started = false;
    const recording = recordNativeSpeech(bridge, 240, signal, () => { started = true; });
    await Promise.resolve();
    assert.equal(started, true);
    emit({ kind: 'interrupted', run: 'old' });
    emit({ kind: 'limit', run: 'old' });
    assert.equal(stops, 0);
    if (mode === '手动停止') recording.stop();
    else emit({ kind: 'limit', run });
    assert.equal(stops, 1);
    recording.stop();
    emit({ kind: 'limit', run });
    const result = await recording.result;
    assert.equal(stops, 1);
    assert.deepEqual(offsets, [0, 49152]);
    assert.deepEqual(discarded, [run]);
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      assert.equal(url, '/api/speech/transcriptions');
      assert.equal(init.method, 'POST');
      assert.equal(new Headers(init.headers).get('content-type'), 'audio/wav');
      assert.equal(init.signal, signal);
      assert.deepEqual(Buffer.from(init.body as ArrayBuffer), wav);
      return Response.json({ text: '草稿' });
    });
    assert.deepEqual(await transcribeSpeech(result, signal), { text: '草稿' });
  });
}

test('等待权限时取消，立即丢弃，迟到的启动成功不再改变状态', async () => {
  let release!: () => void;
  let started = false;
  let discarded = false;
  const { bridge } = fakeMobileBridge('device', {
    start: () => new Promise<void>(resolve => { release = resolve; }),
    async discard() { discarded = true; },
  });
  const controller = new AbortController();
  const recording = recordNativeSpeech(bridge, 10, controller.signal, () => { started = true; });
  controller.abort();
  await assert.rejects(recording.result, { name: 'AbortError' });
  assert.equal(discarded, true);
  release();
  await Promise.resolve();
  assert.equal(started, false);
});

test('读块时中断，迟到的数据不能触发下一次读取', async () => {
  let run = '';
  let reads = 0;
  let discarded = false;
  let reply!: () => void;
  const { bridge, emit } = fakeMobileBridge('device', {
    async start(input) { run = input.run; },
    async stop() { return { bytes: 48 }; },
    read() {
      reads++;
      return new Promise(resolve => { reply = () => resolve({ base64: 'AAAA', eof: false }); });
    },
    async discard() { discarded = true; },
  });
  const recording = recordNativeSpeech(bridge, 10, new AbortController().signal, () => {});
  emit({ kind: 'limit', run });
  await Promise.resolve();
  emit({ kind: 'interrupted', run });
  await assert.rejects(recording.result, /录音已中断/);
  assert.equal(discarded, true);
  reply();
  await Promise.resolve();
  assert.equal(reads, 1);
});

test('拒绝权限时提示应用设置，允许下一次重试', async () => {
  for (const code of ['DENIED', 'SETTINGS']) {
    const { bridge } = fakeMobileBridge('device', { async start() { throw { code }; } });
    const recording = recordNativeSpeech(bridge, 10, new AbortController().signal, () => {});
    await assert.rejects(recording.result, /应用权限设置.*麦克风/);
  }
});

test('拒绝空录音、超过服务时限的数据和提前结束的块', async () => {
  for (const bytes of [44, 32046, 48]) {
    let reads = 0;
    let discarded = false;
    const { bridge } = fakeMobileBridge('device', {
      async start({ maxSeconds }) { assert.equal(maxSeconds, 1); },
      async stop() { return { bytes }; },
      async read() { reads++; return { base64: 'AAAA', eof: true }; },
      async discard() { discarded = true; },
    });
    const recording = recordNativeSpeech(bridge, 1, new AbortController().signal, () => {});
    await Promise.resolve();
    recording.stop();
    await assert.rejects(recording.result, bytes === 44 ? /录音为空/ : /录音数据无效/);
    assert.equal(reads, bytes === 48 ? 1 : 0);
    assert.equal(discarded, true);
  }
});
