import { access, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Arch, build, Platform } from 'electron-builder';
import { desktop, desktopScripts, electronDir, run, sha256, source, stageBundle, verifiedArchive } from './bundle.mjs';
import { debian } from './debian.mjs';
import { writeUninstallManifest } from './uninstall-manifest.mjs';
import { desktopPackageTarget, windowsInstallerOptions } from './package-target.mjs';

const { platform, win, local, cross, installer } = desktopPackageTarget(process.argv.slice(2));
const output = join(source, 'dist');
await mkdir(output, { recursive: true });
const stage = await mkdtemp(join(output, `${local ? 'local' : 'release'}-${platform}-x64-`));
const temporary = join(stage, 'staging');
const { app, runtime, service, icon } = await stageBundle(temporary, platform, 'x64');
const version = desktop.devDependencies.electron;
let electronDist = join(electronDir, 'dist');
if (cross) {
  const name = `electron-v${version}-win32-x64.zip`;
  const hashes = JSON.parse(await readFile(join(electronDir, 'checksums.json'), 'utf8'));
  electronDist = await verifiedArchive(temporary, name, `https://github.com/electron/electron/releases/download/v${version}/${name}`,
    hashes[name], process.env.MULTIVAC_ELECTRON_ARCHIVE);
} else {
  await access(join(electronDist, win ? 'electron.exe' : 'electron'));
  if ((await readFile(join(electronDist, 'version'), 'utf8')).trim() !== version) throw new Error('Electron 版本与锁文件不一致。');
}

const suffix = local ? '-local' : '';
const base = `Multivac-${desktop.version}-${win ? 'windows' : 'linux'}-x64${suffix}`;
const built = join(temporary, 'built');
const artifacts = [];
const target = win ? Platform.WINDOWS : Platform.LINUX;
let appOut;
await build({ projectDir: source, targets: target.createTarget([installer ? 'nsis' : 'dir'], Arch.x64),
  // 在应用签名和归档完成后、编译 NSIS 前生成清单，使用最终文件内容和实际输出目录。
  ...(installer ? { effectiveOptionComputed: async ([defines]) => {
    const manifest = join(temporary, 'uninstall-files.txt');
    await writeUninstallManifest(appOut, manifest);
    defines.MULTIVAC_MANIFEST = manifest;
    return false;
  } } : {}),
  publish: 'never', config: {
    appId: 'com.multivac.desktop', productName: 'Multivac', electronVersion: version,
    electronDist, publish: null, asar: true, npmRebuild: false, forceCodeSigning: win && !local,
    directories: { app, output: built }, files: [...desktopScripts, 'package.json'],
    // 复制完整生产依赖，防止 electron-builder 按渲染器的依赖图裁掉服务端内容。
    afterPack: async ({ appOutDir }) => {
      appOut = appOutDir;
      await rm(join(appOutDir, 'resources', 'default_app.asar'), { force: true });
      for (const [dir, target] of [[runtime, 'runtime'], [service, 'service']]) {
        await cp(dir, join(appOutDir, 'resources', target), { recursive: true, verbatimSymlinks: true });
      }
    },
    ...(win ? {
      // 本地试装仍写入产品名称和图标，不使用构建机的签名凭据。
      win: { icon, signExecutable: !local },
      ...(cross && installer ? { toolsets: { nsis: '1.2.1' } } : {}),
      nsis: windowsInstallerOptions(base, cross),
    } : { linux: { icon, executableName: 'multivac', category: 'Development' } }),
  } });

if (installer) artifacts.push(join(built, `${base}.exe`));
if (cross) {
  await access(join(appOut, 'Multivac.exe'));
  const portable = join(temporary, 'Multivac');
  const zip = join(temporary, `${base}.zip`);
  await rename(appOut, portable);
  run('zip', ['-q', '-r', '-4', zip, 'Multivac'], { cwd: temporary });
  artifacts.push(zip);
} else if (!win) {
  // Chromium 使用内核的 user namespace 沙箱，不分发 setuid 后备程序。
  await rm(join(appOut, 'chrome-sandbox'), { force: true });
  const candidate = join(temporary, `${base}.deb`);
  await debian({ temporary, appOut, icon, candidate, local });
  artifacts.push(candidate);
}
for (const file of artifacts) {
  const name = basename(file);
  const result = join(stage, name);
  const digest = await sha256(file);
  await rename(file, result);
  await writeFile(result + '.sha256', `${digest}  ${name}\n`);
  console.log(`${local ? '本地试装' : '构建完成'} ${result}\nSHA-256 ${digest}`);
}
await rm(temporary, { recursive: true });
