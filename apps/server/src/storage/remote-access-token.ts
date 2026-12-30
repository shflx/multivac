import { checkPrivateFile, openPrivateOutput, privateDirectory } from '../host/private-storage.js';
import { publishFileSync } from '../host/durable-files.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function remoteTokenPath(dataDir: string): string {
  return join(dataDir, 'remote-access-token');
}

/** 只读完整的常规文件，不跟随 token 文件的符号链接，也不在损坏时悄悄换密钥。 */
function readStoredToken(path: string): string {
  checkPrivateFile(path);
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    checkPrivateFile(path, descriptor);
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.size < 64 || stat.size > 65) {
      throw new Error('保存的远程 token 文件无效，请在本机检查 remote-access-token 文件。');
    }
    const content = readFileSync(descriptor, 'utf8');
    if (!/^[a-f0-9]{64}\n?$/u.test(content)) {
      throw new Error('保存的远程 token 文件无效，请在本机检查 remote-access-token 文件。');
    }
    // 已有文件同样收紧权限，凭据只允许所属用户读写。
    if (process.platform !== 'win32') fchmodSync(descriptor, 0o600);
    return content.trimEnd();
  } finally {
    closeSync(descriptor);
  }
}

/** 首次显式开启远程访问时生成 256 位随机 token，此后按数据目录复用。 */
export function loadOrCreateRemoteToken(dataDir: string): string {
  privateDirectory(dataDir);
  const path = remoteTokenPath(dataDir);
  try {
    return readStoredToken(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  const token = randomBytes(32).toString('hex');
  const descriptor = openPrivateOutput(temporaryPath);
  try {
    try { writeFileSync(descriptor, `${token}\n`, { flush: true }); }
    finally { closeSync(descriptor); }
    // 发布时发生冲突只读取先发布的完整令牌，不覆盖并发创建的凭据。
    try { publishFileSync(temporaryPath, path, 'exclusive'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  } finally {
    try { unlinkSync(temporaryPath); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return readStoredToken(path);
}
