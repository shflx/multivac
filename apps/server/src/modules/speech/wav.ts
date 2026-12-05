import { SPEECH_SAMPLE_RATE } from '@multivac/contracts';

const BYTES_PER_SAMPLE = 2;
export const WAV_HEADER_BYTES = 44;

/** 检查 RIFF 边界、PCM 参数和数据块，对未知附加块只做有界跳过。 */
export function readWav(audio: Buffer): Buffer | undefined {
  if (audio.length < WAV_HEADER_BYTES || audio.toString('ascii', 0, 4) !== 'RIFF' ||
      audio.readUInt32LE(4) !== audio.length - 8 || audio.toString('ascii', 8, 12) !== 'WAVE') return;
  let format = false;
  let pcm: Buffer | undefined;
  for (let offset = 12; offset < audio.length;) {
    if (offset + 8 > audio.length) return;
    const id = audio.toString('ascii', offset, offset + 4);
    const length = audio.readUInt32LE(offset + 4);
    const start = offset + 8;
    offset = start + length + (length % 2);
    if (offset > audio.length) return;
    if (id === 'fmt ') {
      if (format || length < 16 || audio.readUInt16LE(start) !== 1 || audio.readUInt16LE(start + 2) !== 1 ||
          audio.readUInt32LE(start + 4) !== SPEECH_SAMPLE_RATE || audio.readUInt32LE(start + 8) !== SPEECH_SAMPLE_RATE * BYTES_PER_SAMPLE ||
          audio.readUInt16LE(start + 12) !== BYTES_PER_SAMPLE || audio.readUInt16LE(start + 14) !== 16) return;
      format = true;
    } else if (id === 'data') {
      if (!format || pcm || !length || length % BYTES_PER_SAMPLE) return;
      pcm = audio.subarray(start, start + length);
    }
  }
  return pcm;
}

export function encodeWav(pcm: Uint8Array): Buffer<ArrayBuffer> {
  const wav = Buffer.alloc(WAV_HEADER_BYTES + pcm.byteLength);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(SPEECH_SAMPLE_RATE, 24);
  wav.writeUInt32LE(SPEECH_SAMPLE_RATE * BYTES_PER_SAMPLE, 28);
  wav.writeUInt16LE(BYTES_PER_SAMPLE, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(pcm.byteLength, 40);
  wav.set(pcm, WAV_HEADER_BYTES);
  return wav;
}

/** 在上限前最多两秒搜索最安静的 20 ms；同样安静时优先靠近上限。 */
export function quietCut(pcm: Buffer, start: number, limit: number): number {
  const window = SPEECH_SAMPLE_RATE / 50 * BYTES_PER_SAMPLE;
  const earliest = Math.max(start, limit - SPEECH_SAMPLE_RATE * BYTES_PER_SAMPLE * 2, limit - (limit - start) / 2);
  let best = limit;
  let energy = Infinity;
  for (let end = limit; end - window >= earliest; end -= window) {
    let sum = 0;
    for (let i = end - window; i < end; i += BYTES_PER_SAMPLE) sum += Math.abs(pcm.readInt16LE(i));
    if (sum < energy) {
      energy = sum;
      best = end - window / 2;
    }
  }
  return best;
}
