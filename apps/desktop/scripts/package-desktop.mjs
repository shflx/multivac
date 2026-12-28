import { access, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Arch, build, Platform } from 'electron-builder';
import { desktop, electronDir, run, sha256, source, stageBundle, verifiedArchive } from './bundle.mjs';
import { debian } from './debian.mjs';

const platform = process.argv[2];
const win = platform === 'win32';
const local = process.argv.includes('--local');
const cross = platform !== process.platform;
if (!['win32', 'linux'].includes(platform) || process.arch !== 'x64'
  || cross && !(win && local && process.platform === 'linux' && process.argv.includes('--cross'))) {
  throw new Error('使用对应的 x64 原生系统构建。仅 Linux 上的 Windows 试装 ZIP 可显式使用 --local --cross。');
}
if (win && !local && !process.env.CSC_LINK && !process.env.WIN_CSC_LINK) {
  throw new Error('Windows 发布包需要配置代码签名。仅本机试装请显式传 --local。');
}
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
const name = `Multivac-${desktop.version}-${win ? 'windows' : 'linux'}-x64${suffix}.${cross ? 'zip' : win ? 'exe' : 'deb'}`;
const candidate = join(temporary, name);
const built = join(temporary, 'built');
const target = win ? Platform.WINDOWS : Platform.LINUX;
let appOut;
await build({ projectDir: source, targets: target.createTarget([win && !cross ? 'nsis' : 'dir'], Arch.x64),
  publish: 'never', config: {
    appId: 'com.multivac.desktop', productName: 'Multivac', electronVersion: version,
    electronDist, publish: null, asar: true, npmRebuild: false, forceCodeSigning: win && !local,
    directories: { app, output: built }, files: ['main.mjs', 'service.mjs', 'package.json'],
    // 复制完整生产依赖，防止 electron-builder 按渲染器的依赖图裁掉服务端内容。
    afterPack: async ({ appOutDir }) => {
      appOut = appOutDir;
      await rm(join(appOutDir, 'resources', 'default_app.asar'), { force: true });
      for (const [dir, target] of [[runtime, 'runtime'], [service, 'service']]) {
        await cp(dir, join(appOutDir, 'resources', target), { recursive: true, verbatimSymlinks: true });
      }
    },
    ...(win ? {
      win: { icon, signAndEditExecutable: !cross },
      nsis: { oneClick: false, perMachine: false, artifactName: name, deleteAppDataOnUninstall: false },
    } : { linux: { icon, executableName: 'multivac', category: 'Development' } }),
  } });

if (cross) {
  await access(join(appOut, 'Multivac.exe'));
  const portable = join(temporary, 'Multivac');
  await rename(appOut, portable);
  run('zip', ['-q', '-r', '-4', candidate, 'Multivac'], { cwd: temporary });
} else if (win) {
  await rename(join(built, name), candidate);
} else {
  // Chromium 使用内核的 user namespace 沙箱，不分发 setuid 后备程序。
  await rm(join(appOut, 'chrome-sandbox'), { force: true });
  await debian({ temporary, appOut, icon, candidate, local });
}
const result = join(stage, basename(candidate));
const digest = await sha256(candidate);
await rename(candidate, result);
await writeFile(result + '.sha256', `${digest}  ${name}\n`);
await rm(temporary, { recursive: true });
console.log(`${local ? '本地试装' : '构建完成'} ${result}\nSHA-256 ${digest}`);
