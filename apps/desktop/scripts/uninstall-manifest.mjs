import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** 清单只嵌入卸载程序。逐层记录路径分量，避免把构建机的绝对路径带到用户机。 */
export async function writeUninstallManifest(root, target) {
  const records = [];
  async function walk(directory) {
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const file = join(directory, item.name);
      if (/[\\/:*?"<>|\x00-\x1f]|[. ]$/u.test(item.name)) throw new Error(`无效的 Windows 包路径：${file}`);
      if (item.isDirectory()) {
        records.push('+' + item.name);
        await walk(file);
        records.push('-');
      } else if (item.isFile()) {
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(file)) hash.update(chunk);
        records.push(hash.digest('hex') + item.name);
      } else throw new Error(`不支持的安装条目：${file}`);
    }
  }
  await walk(root);
  await writeFile(target, [...records, '!', ''].join('\r\n'), 'utf16le');
}
