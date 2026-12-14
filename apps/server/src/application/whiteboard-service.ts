import { createHash } from 'node:crypto';
import { WhiteboardImageMetaSchema, type WhiteboardWrite } from '@multivac/contracts';
import { checkSchema } from '../modules/validation.js';
import { WhiteboardError, type WhiteboardRepository } from '../modules/whiteboard/whiteboard.js';
import { ImageError, validateImage } from './validate-image.js';

function fingerprint(write: WhiteboardWrite) {
  const json = JSON.stringify(write, (_, value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
  return createHash('sha256').update(json).digest('hex');
}

// sharp 对带 acTL 的 PNG 也可能只解码首帧，且不返回 pages。
function animatedPng(data: Buffer) {
  for (let offset = 8; offset + 12 <= data.length; offset += 12 + data.readUInt32BE(offset)) {
    if (data.toString('latin1', offset + 4, offset + 8) === 'acTL') return true;
  }
  return false;
}

export class WhiteboardService {
  private decoding = 0;

  constructor(private readonly repository: WhiteboardRepository) {}

  snapshot() { return this.repository.snapshot(); }

  apply(write: WhiteboardWrite) {
    return this.repository.apply(write, fingerprint(write), new Date().toISOString());
  }

  receipt(id: string) {
    const receipt = this.repository.receipt(id);
    if (!receipt) throw new WhiteboardError(404, 'RECEIPT_NOT_FOUND', '未查到写入回执。');
    return receipt;
  }

  points(before: number, limit: number) {
    return this.repository.points(before, limit, new Date().toISOString());
  }

  image(id: string) {
    const image = this.repository.image(id);
    if (!image) throw new WhiteboardError(404, 'IMAGE_NOT_FOUND', '找不到白板图片。');
    return image;
  }

  async putImage(scope: string, id: string, data: Buffer) {
    if (createHash('sha256').update(data).digest('hex') !== id) throw new WhiteboardError(400, 'DIGEST_MISMATCH', '图片摘要不符。');
    if (this.decoding >= 2) throw new WhiteboardError(429, 'IMAGE_BUSY', '请稍后重试图片上传。');
    this.decoding++;
    try {
      const { width, height, format } = await validateImage(data);
      const meta = { id, width, height, bytes: data.length, mime: `image/${format}` };
      if (!checkSchema(WhiteboardImageMetaSchema, meta) || (format === 'png' && animatedPng(data))) {
        throw new WhiteboardError(415, 'INVALID_IMAGE', '白板只支持静态图片。');
      }
      return this.repository.putImage(scope, meta, data, new Date().toISOString());
    } catch (error) {
      if (error instanceof ImageError) throw new WhiteboardError(error.status, 'INVALID_IMAGE', error.message);
      throw error;
    } finally { this.decoding--; }
  }

  startMaintenance() {
    const run = () => {
      let more = false;
      try { more = this.repository.prune(new Date().toISOString(), 16); }
      catch { process.emitWarning('白板过期数据清理失败，将于下次维护时重试。'); }
      timer = setTimeout(run, more ? 100 : 86400000).unref();
    };
    let timer = setTimeout(run, 0).unref();
    return () => clearTimeout(timer);
  }
}
