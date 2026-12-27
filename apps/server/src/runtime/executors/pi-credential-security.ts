import { constants } from 'node:fs';
import { checkPrivateFile, privateDirectory } from '../../host/private-storage.js';
import { lstat, open } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ModelAccessError } from '../../modules/model-settings/model-access.js';

/** 只准备权限和空文件，凭据内容的读写/锁仍全部由 Pi CredentialStore 完成。 */
export async function securePiAuthFile(path: string): Promise<void> {
  try { privateDirectory(dirname(path)); } catch { throw new ModelAccessError('ACCESS_UNAVAILABLE'); }
  const parent = await lstat(dirname(path));
  if (!parent.isDirectory() || parent.isSymbolicLink() ||
    (process.getuid && parent.uid !== process.getuid()) || (process.platform !== 'win32' && (parent.mode & 0o022) !== 0)) {
    throw new ModelAccessError('ACCESS_UNAVAILABLE');
  }
  try {
    const created = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    try { await created.writeFile('{}'); await created.sync(); } finally { await created.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  try { checkPrivateFile(path); } catch { throw new ModelAccessError('ACCESS_UNAVAILABLE'); }
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    try { checkPrivateFile(path, handle.fd); } catch { throw new ModelAccessError('ACCESS_UNAVAILABLE'); }
    const descriptor = await handle.stat();
    if (!descriptor.isFile() || descriptor.nlink !== 1 ||
      (process.getuid && descriptor.uid !== process.getuid())) throw new ModelAccessError('ACCESS_UNAVAILABLE');
    // chmod 会改变 ctime，使 Pi 原生凭据缓存失效；只修复不合规的权限。
    if (process.platform !== 'win32' && (descriptor.mode & 0o7777) !== 0o600) {
      await handle.chmod(0o600);
      await handle.sync();
    }
    const current = await lstat(path);
    if (!current.isFile() || current.ino !== descriptor.ino || current.dev !== descriptor.dev || current.nlink !== 1 ||
      (process.getuid && current.uid !== process.getuid()) || (process.platform !== 'win32' && (current.mode & 0o7777) !== 0o600)) throw new ModelAccessError('ACCESS_UNAVAILABLE');
  } finally { await handle.close(); }
}
