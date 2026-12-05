import { SPEECH_SAMPLE_RATE } from '@multivac/contracts';
import workletUrl from './pcm-worklet.js?url&no-inline';

function encodeWav(chunks: Int16Array[], samples: number): ArrayBuffer {
  const bytes = samples * 2;
  const wav = new ArrayBuffer(44 + bytes);
  const view = new DataView(wav);
  for (const [offset, text] of [[0, 'RIFF'], [8, 'WAVEfmt '], [36, 'data']] as const) {
    for (let index = 0; index < text.length; index++) view.setUint8(offset + index, text.charCodeAt(index));
  }
  view.setUint32(4, 36 + bytes, true);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, SPEECH_SAMPLE_RATE, true);
  view.setUint32(28, SPEECH_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(40, bytes, true);
  let offset = 44;
  for (const chunk of chunks) for (const sample of chunk) {
    view.setInt16(offset, sample, true);
    offset += 2;
  }
  return wav;
}

export function recordSpeech(maxSeconds: number, signal: AbortSignal, onRecording: () => void) {
  const context = new AudioContext();
  let stream: MediaStream | undefined;
  let node: AudioWorkletNode | undefined;
  let limitTimer: number | undefined;
  let flushTimer: number | undefined;
  let stopping = false;
  let finished = false;
  const chunks: Int16Array[] = [];
  let count = 0;
  const releaseMic = () => stream?.getTracks().forEach(track => track.stop());
  const stop = () => {
    if (finished || stopping || !node) return;
    stopping = true;
    releaseMic();
    node.port.postMessage('stop');
    flushTimer = window.setTimeout(() => finish(new Error('无法结束录音，请重试。')), 2000);
  };
  let finish: (error?: unknown) => void;
  const result = new Promise<ArrayBuffer>((resolve, reject) => {
    finish = (error?: unknown) => {
      if (finished) return;
      finished = true;
      window.clearTimeout(limitTimer);
      window.clearTimeout(flushTimer);
      signal.removeEventListener('abort', abort);
      releaseMic();
      node?.port.close();
      if (context.state !== 'closed') void context.close().catch(() => {});
      try {
        if (error !== undefined) reject(error);
        else if (!count) reject(new Error('这段录音为空，请重试。'));
        else resolve(encodeWav(chunks, count));
      } catch (cause) { reject(cause); }
      finally { chunks.length = 0; }
    };
    const abort = () => finish(signal.reason);
    if (signal.aborted) { abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    // 在按钮的用户手势内启动 AudioContext，以兼容 Safari。
    const resumed = context.resume();
    const permission = navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } }).then(value => {
      stream = value;
      if (finished) releaseMic();
      return value;
    });
    void (async () => {
      const [, mic] = await Promise.all([resumed, permission]);
      signal.throwIfAborted();
      await context.audioWorklet.addModule(workletUrl);
      signal.throwIfAborted();
      node = new AudioWorkletNode(context, 'multivac-speech-pcm', {
        channelCount: 1, channelCountMode: 'explicit',
        processorOptions: { targetRate: SPEECH_SAMPLE_RATE, maxSamples: maxSeconds * SPEECH_SAMPLE_RATE },
      });
      node.port.onmessage = ({ data }) => {
        if (data.done) { finish(); return; }
        const chunk = (data.samples as Int16Array).subarray(0, data.used);
        chunks.push(chunk);
        count += chunk.length;
      };
      node.onprocessorerror = () => finish(new Error('录音处理失败，请重试。'));
      for (const track of mic.getAudioTracks()) track.addEventListener('ended', stop, { once: true });
      // Worklet 不写入输出，因此不会把麦克风声音回放到扬声器。
      context.createMediaStreamSource(mic).connect(node).connect(context.destination);
      limitTimer = window.setTimeout(stop, maxSeconds * 1000);
      onRecording();
    })().catch(error => finish(error));
  });
  return { stop, result };
}
