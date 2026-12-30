import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveRuntimeConfig } from '../src/runtime-config.js';

test('安装目录与数据、工作根互不包含，包括尚未创建的路径及目录别名', t => {
  const home = mkdtempSync(join(tmpdir(), 'multivac-install-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const install = join(home, 'Apps', 'Multivac');
  const alias = join(home, 'alias');
  mkdirSync(install, { recursive: true });
  symlinkSync(install, alias, process.platform === 'win32' ? 'junction' : 'dir');
  for (const key of ['MULTIVAC_WORK_ROOT', 'MULTIVAC_DATA_DIR']) {
    const config = (path: string) => resolveRuntimeConfig({ MULTIVAC_INSTALL_DIR: install, [key]: path }, 'production', home);
    for (const path of [install, join(home, 'Apps'), join(install, 'new', 'work'), join(home, 'apps', 'MULTIVAC', 'tasks')]) {
      assert.throws(() => config(path), /安装目录/);
    }
    // Windows 在重叠比较之前就会拒绝目录联接。
    assert.throws(() => config(join(alias, 'data')), /安装目录|NTFS/);
    assert.doesNotThrow(() => config(`${install}-files`));
  }
  for (const name of ['.multivac', 'Multivac']) {
    assert.throws(() => resolveRuntimeConfig({ MULTIVAC_INSTALL_DIR: join(home, name) }, 'production', home), /安装目录/);
  }
});
