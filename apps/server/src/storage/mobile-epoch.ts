import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MobileInstance } from '@multivac/contracts';
import { checkSchema } from '../modules/validation.js';

export function mobileInput(...fields: string[]): Buffer {
  return Buffer.concat(fields.flatMap(field => {
    const data = Buffer.from(field, 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    return [length, data];
  }));
}

export function mobileHmac(key: Buffer, ...fields: string[]): Buffer {
  return createHmac('sha256', key).update(mobileInput(...fields)).digest();
}

function privateDirectory(path: string, create: boolean): void {
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || (stat.mode & 0o777) !== 0o700) throw new Error('手机私有目录无效。');
}

/** 临时文件完整落盘后才排他发布；已有代次绝不补建根密钥。 */
export function mobileRoot(dataDir: string, instanceId: string, create: boolean): Buffer {
  if (!checkSchema(MobileInstance, instanceId)) throw new Error('实例身份无效。');
  const parent = join(dataDir, 'private'), dir = join(parent, 'mobile');
  privateDirectory(parent, create);
  privateDirectory(dir, create);
  const path = join(dir, `${instanceId}.key`);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && create) {
    const tmp = join(dir, `${randomUUID()}.tmp`);
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      try { writeFileSync(fd, randomBytes(32)); fsyncSync(fd); } finally { closeSync(fd); }
      linkSync(tmp, path);
    } finally { unlinkSync(tmp); }
  } else if (!stat?.isFile()) throw new Error('手机根密钥缺失或无效。');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.nlink !== 1 || file.size !== 32 || (file.mode & 0o777) !== 0o600) throw new Error('手机根密钥无效。');
    const root = readFileSync(fd);
    if (root.length !== 32) throw new Error('手机根密钥损坏。');
    return root;
  } finally { closeSync(fd); }
}
