import { SPEECH_MAX_SECONDS, SPEECH_SAMPLE_RATE, type MobileBridge } from '@multivac/contracts';
import { newCommandId } from '../../data/command-id.js';

const HEADER_BYTES = 44;
const CHUNK_BYTES = 48 * 1024;

function recordingError(cause: unknown) {
  const code = typeof cause === 'object' && cause && 'code' in cause ? cause.code : undefined;
  switch (code) {
    case 'DENIED':
    case 'SETTINGS': return new Error('请在系统的应用权限设置中允许 Multivac 访问麦克风。');
    case 'BUSY': return new Error('麦克风正在使用，请稍后重试。');
    case 'INTERRUPTED': return new Error('录音已中断，请重试。');
    case 'UNSUPPORTED': return new Error('无法访问麦克风，请检查设备。');
    default: return new Error('录音失败，请重试。');
  }
}

export function recordNativeSpeech(bridge: MobileBridge, maximum: number, signal: AbortSignal, onRecording: () => void) {
  const run = newCommandId();
  const maxSeconds = Math.max(1, Math.min(SPEECH_MAX_SECONDS, Math.floor(maximum)));
  let stop = () => {};
  let unlisten = () => {};
  let abort = () => {};
  let finished = false;

  const result = new Promise<ArrayBuffer>((resolve, reject) => {
    const fail = (error: unknown) => {
      finished = true;
      reject(error);
    };
    abort = () => fail(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });

    async function collect() {
      // limit 已封口，但仍须调用 stop 获取总字节数。按原始字节偏移拉取，不能拼接 Base64 字符串。
      const { bytes } = await bridge.stop({ run });
      if (finished) return;
      if (bytes === HEADER_BYTES) return fail(new Error('这段录音为空，请重试。'));
      const invalid = new Error('录音数据无效，请重试。');
      if (!Number.isInteger(bytes) || bytes < HEADER_BYTES || bytes % 2 || bytes > HEADER_BYTES + maxSeconds * SPEECH_SAMPLE_RATE * 2) {
        return fail(invalid);
      }
      const wav = new Uint8Array(bytes);
      let offset = 0;
      while (offset < bytes) {
        const { base64, eof } = await bridge.read({ run, offset });
        if (finished) return;
        if (typeof base64 !== 'string' || base64.length > CHUNK_BYTES / 3 * 4) return fail(invalid);
        const chunk = atob(base64);
        const end = offset + chunk.length;
        if (!chunk.length || end > bytes || eof !== (end === bytes)) return fail(invalid);
        for (let i = 0; i < chunk.length; i++) wav[offset++] = chunk.charCodeAt(i);
      }
      finished = true;
      resolve(wav.buffer);
    }

    let stopping = false;
    stop = () => {
      if (finished || stopping) return;
      stopping = true;
      void collect().catch(cause => fail(recordingError(cause)));
    };
    unlisten = bridge.listen(event => {
      if (finished || !('run' in event) || event.run !== run) return;
      if (event.kind === 'limit') stop();
      else if (event.kind === 'interrupted') fail(recordingError({ code: 'INTERRUPTED' }));
    });
    void bridge.start({ run, maxSeconds }).then(() => {
      if (!finished && !stopping) onRecording();
    }).catch(cause => fail(recordingError(cause)));
  }).finally(() => {
    signal.removeEventListener('abort', abort);
    unlisten();
    // 权限弹窗或分块读取可能仍在等待；不等迟到回调或清理回执才结束本轮。
    void bridge.discard({ run }).catch(() => {});
  });
  return { stop, result };
}
