import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { IMAGE_LIMITS, type DailyImage } from '@multivac/contracts';
import { ImageError, validateImage } from '../../application/validate-image.js';
import { DailyError, type DailyRepository } from './repository.js';

/** 日常事项附带图片存储：校验真实图片字节后按内容哈希落盘，供预览与转成任务时复制。 */
export class DailyImageService {
  constructor(
    private readonly repo: DailyRepository,
    private readonly directory: string,
    private readonly now = () => new Date(),
  ) {}

  async upload(name: string, base64: string, assertCurrent?: () => void): Promise<DailyImage> {
    const cleanName = name.trim().replace(/[\x00-\x1f\x7f]/gu, '').slice(0, 200) || '图片.png';
    const data = Buffer.from(base64, 'base64');
    if (!data.length || data.length > IMAGE_LIMITS.bytes) {
      throw new DailyError('单张图片不能为空，且不超过 10 MiB。', 413);
    }
    let metadata: Awaited<ReturnType<typeof validateImage>>;
    try {
      metadata = await validateImage(data);
    } catch (error) {
      if (error instanceof ImageError) throw new DailyError(error.message, error.status);
      throw error;
    }
    const id = createHash('sha256').update(data).digest('hex');
    const mimeType = `image/${metadata.format === 'jpeg' ? 'jpeg' : metadata.format}`;
    const existing = this.repo.getImage(id);
    if (existing) {
      return { ...existing, name: cleanName };
    }
    assertCurrent?.();
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    assertCurrent?.();
    await writeFile(join(this.directory, id), data, { mode: 0o600 });
    const image: DailyImage = { id, name: cleanName, mimeType, bytes: data.length };
    assertCurrent?.();
    this.repo.saveImage(image, this.now().toISOString());
    return image;
  }

  async read(id: string): Promise<{ image: DailyImage; data: Buffer }> {
    if (!/^[a-f0-9]{64}$/u.test(id)) throw new DailyError('图片不存在。', 404);
    const image = this.repo.getImage(id);
    if (!image) throw new DailyError('图片不存在。', 404);
    try {
      const data = await readFile(join(this.directory, id));
      return { image, data };
    } catch {
      throw new DailyError('图片文件不可用。', 404);
    }
  }
}
