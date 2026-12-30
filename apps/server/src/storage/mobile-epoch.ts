import { randomBytes, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openPrivateOutput, privateSubdirectory, readPrivateFile } from '../host/private-storage.js';
import { publishFileSync } from '../host/durable-files.js';
import { MobileInstance } from '@multivac/contracts';
import { checkSchema } from '../modules/validation.js';

/** 临时文件完整落盘后才排他发布；已有代次绝不补建根密钥。 */
export function mobileRoot(dataDir: string, instanceId: string, create: boolean): Buffer {
  if (!checkSchema(MobileInstance, instanceId)) throw new Error('实例身份无效。');
  const parent = join(dataDir, 'private'), dir = join(parent, 'mobile');
  if (!privateSubdirectory(parent, create, 0o700) || !privateSubdirectory(dir, create, 0o700)) {
    throw new Error('手机私有目录无效。');
  }
  const path = join(dir, `${instanceId}.key`);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && create) {
    const tmp = join(dir, `${randomUUID()}.tmp`);
    const fd = openPrivateOutput(tmp);
    try {
      try { writeFileSync(fd, randomBytes(32)); fsyncSync(fd); } finally { closeSync(fd); }
      publishFileSync(tmp, path, 'exclusive');
    } finally {
      if (lstatSync(tmp, { throwIfNoEntry: false })) unlinkSync(tmp);
    }
  } else if (!stat?.isFile()) throw new Error('手机根密钥缺失或无效。');
  const root = readPrivateFile(path, { maxBytes: 32, mode: 0o600 });
  if (root.length !== 32) throw new Error('手机根密钥损坏。');
  return root;
}
