import assert from 'node:assert/strict';
import test from 'node:test';
import { desktopPackageTarget, windowsInstallerOptions } from './scripts/package-target.mjs';

const linux = { platform: 'linux', arch: 'x64', env: {} };
const windows = { ...linux, platform: 'win32' };

test('Windows 原生包默认构建安装程序，正式构建必须有签名来源', () => {
  assert.throws(() => desktopPackageTarget(['win32'], windows), /代码签名/);
  for (const key of ['CSC_LINK', 'WIN_CSC_LINK']) {
    const release = desktopPackageTarget(['win32'], { ...windows, env: { [key]: 'certificate' } });
    assert.deepEqual(release, { platform: 'win32', win: true, local: false, cross: false, installer: true });
  }
  assert.equal(desktopPackageTarget(['win32', '--local'], windows).installer, true);
});

test('Windows 原生安装和交叉试装均允许用户选目录并保留应用数据', () => {
  for (const cross of [false, true]) {
    const options = windowsInstallerOptions('Multivac', cross);
    assert.equal(options.oneClick, false);
    assert.equal(options.perMachine, false);
    assert.equal(options.allowToChangeInstallationDirectory, true);
    assert.equal(options.deleteAppDataOnUninstall, false);
    assert.equal(options.artifactName, 'Multivac.exe');
    assert.equal(options.packElevateHelper, cross ? false : undefined);
  }
});

test('Linux 交叉构建默认只产出 ZIP，可显式同时构建 NSIS 试装包', () => {
  const flags = ['win32', '--local', '--cross'];
  assert.deepEqual(desktopPackageTarget(flags, linux), { platform: 'win32', win: true, local: true, cross: true, installer: false });
  assert.equal(desktopPackageTarget([...flags, '--with-installer'], linux).installer, true);
  assert.equal(desktopPackageTarget(['linux', '--local'], linux).installer, false);
});

test('拒绝错误目标、跨架构、交叉发布和选项误用', () => {
  for (const args of [
    ['win32'], ['win32', '--cross'], ['win32', '--local'], ['linux', '--cross', '--local'],
    ['linux', '--with-installer'], ['linux', '--loacl'], ['darwin', '--local'],
  ]) assert.throws(() => desktopPackageTarget(args, linux));
  assert.throws(() => desktopPackageTarget(['linux'], { ...linux, arch: 'arm64' }));
  assert.throws(() => desktopPackageTarget(['win32', '--cross', '--local'], windows));
  assert.throws(() => desktopPackageTarget(['win32', '--cross', '--local'], { ...linux, platform: 'darwin' }));
});
