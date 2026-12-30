import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, copyFile, cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

export const root = fileURLToPath(new URL('../../../', import.meta.url));
export const source = join(root, 'apps/desktop');
// 预加载脚本须与主进程一同复制到暂存目录并进入各平台的 asar。
export const desktopScripts = ['main.mjs', 'preload.cjs', 'service.mjs'];
export const electronDir = dirname(createRequire(import.meta.url).resolve('electron/package.json'));
export const desktop = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
const nodeVersion = '22.23.5';
// 来自 v22.23.5/SHASUMS256.txt。离线缓存与在线下载经过同一校验。
const runtimeHashes = {
  'darwin-arm64': 'e7131995759b61a0170b646010d2ad35a5d37b4cb0d471f3e8317eac6f742f3d',
  'linux-x64': 'c54118104acc524633b5abe106bbf44a53126ec8b4e5fa105cb92b5d7de8a1a1',
  'win-x64': '4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3',
};

export function run(command, args, options = {}) {
  return execFileSync(command, args, { stdio: 'inherit', windowsHide: true, ...options });
}

export async function sha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export async function verifiedArchive(directory, name, url, digest, cache) {
  const file = cache ? resolve(cache) : join(directory, name);
  if (!cache) run('curl', ['--fail', '--silent', '--show-error', '--location', '--retry', '2', '--output', file, url]);
  if (!digest || await sha256(file) !== digest) throw new Error(`${name} 校验失败，未解包。`);
  return file;
}

function npm(node, args, cwd, options = {}) {
  const cli = process.env.npm_execpath;
  if (!cli || !/npm-cli\.js$/iu.test(cli)) throw new Error('请使用 npm run 执行桌面构建。');
  // 构建目标是独立 Node 服务，原生依赖必须针对随包 Node 而非 Electron 编译。
  const env = { ...process.env, ...options };
  for (const key of Object.keys(env)) if (/^path$/iu.test(key)) delete env[key];
  env.PATH = [dirname(node), process.env.PATH].join(delimiter);
  run(node, [cli, ...args], { cwd, env });
}

async function stageRuntime(temporary, runtime, target) {
  const windows = target === 'win-x64';
  const release = `node-v${nodeVersion}-${target}`;
  const name = release + (windows ? '.zip' : '.tar.gz');
  const archive = await verifiedArchive(temporary, name, `https://nodejs.org/dist/v${nodeVersion}/${name}`,
    runtimeHashes[target], process.env.MULTIVAC_NODE_ARCHIVE);
  const binary = windows ? 'node.exe' : 'node';
  const sourceFile = windows ? binary : 'bin/node';
  const files = [`${release}/${sourceFile}`, `${release}/LICENSE`];
  if (target === 'linux-x64') files.push(`${release}/include/node`);
  if (windows && process.platform !== 'win32') run('unzip', ['-q', archive, ...files, '-d', temporary]);
  else run('tar', ['-xf', archive, '-C', temporary, ...files]);
  await mkdir(join(runtime, 'bin'), { recursive: true });
  const node = join(runtime, 'bin', binary);
  await copyFile(join(temporary, release, sourceFile), node);
  await copyFile(join(temporary, release, 'LICENSE'), join(runtime, 'LICENSE'));
  return { node, headers: join(temporary, release) };
}

async function packagePty(service, target, node, headers) {
  const pty = join(service, 'node_modules/node-pty');
  // 可选依赖允许 CLI 降级，但桌面包缺少终端时构建必须失败。
  await access(join(pty, 'package.json'));
  const prebuilds = join(pty, 'prebuilds');
  const remove = path => rm(path, { recursive: true, force: true });
  for (const dir of await readdir(prebuilds)) if (dir !== target) await remove(join(prebuilds, dir));
  if (target === 'linux-x64') {
    npm(node, ['rebuild', 'node-pty', '--foreground-scripts', '--no-bin-links', '--no-audit', '--no-fund'], service,
      { npm_config_nodedir: headers });
    const built = join(pty, 'build/Release/pty.node');
    const binary = join(prebuilds, target, 'pty.node');
    await mkdir(dirname(binary), { recursive: true });
    await copyFile(built, binary);
    await remove(join(pty, 'build'));
  } else if (target === 'win32-x64') {
    for (const file of ['conpty.node', 'conpty_console_list.node', 'conpty/conpty.dll']) await access(join(prebuilds, target, file));
    for (const name of await readdir(join(prebuilds, target))) if (name.endsWith('.pdb')) await remove(join(prebuilds, target, name));
  }
  for (const name of ['src', 'deps', 'scripts', 'third_party', 'binding.gyp']) await remove(join(pty, name));
}

async function stageHelper(service, cross) {
  const host = 'apps/server/native/windows';
  const target = join(service, host, 'dist/multivac-host.exe');
  await mkdir(dirname(target), { recursive: true });
  if (!cross) return copyFile(join(root, host, 'dist/multivac-host.exe'), target);
  // 仅跨平台试装包使用 Mono 编译 .NET Framework 程序。正式构建使用系统 csc。
  const files = (await readdir(join(root, host))).filter(name => name.endsWith('.cs')).sort();
  run('mcs', ['-langversion:5', '-platform:x64', '-optimize+', '-r:System.Web.Extensions.dll', `-out:${target}`, ...files],
    { cwd: join(root, host) });
}

export async function stageBundle(temporary, platform, arch) {
  const cross = process.platform !== platform || process.arch !== arch;
  const app = join(temporary, 'app');
  const service = join(temporary, 'service');
  const runtime = join(temporary, 'runtime');
  const target = `${platform}-${arch}`;
  const release = target === 'win32-x64' ? 'win-x64' : target;
  if (!Object.hasOwn(runtimeHashes, release)) throw new Error('不支持此桌面平台。');
  await mkdir(temporary, { recursive: true });
  const { node, headers } = await stageRuntime(temporary, runtime, release);
  const buildNode = cross ? process.execPath : node;
  // 从空目录构建，避免旧 dist 中已移除的产物进入安装包，也不替换运行中的网站。
  // 开发目录保留的增量缓存不能证明 dist 仍然完整，试装和发布都要重新生成声明。
  npm(process.execPath, ['run', 'build', '-w', '@multivac/contracts', '--',
    '--tsBuildInfoFile', join(temporary, 'contracts.tsbuildinfo')], root);
  for (const name of ['server', 'web']) {
    npm(process.execPath, ['run', 'build', '-w', `@multivac/${name}`, '--', '--outDir', join(temporary, name)], root);
  }

  // 隔离安装固定锁文件中的生产依赖，不从开发机复制 node_modules、项目文件或个人设置。
  for (const path of ['package.json', 'package-lock.json', 'apps/desktop/package.json', 'apps/server/package.json',
    'apps/web/package.json', 'packages/contracts/package.json', 'scripts/patch-pi-responses.mjs', 'scripts/patch-terminals.mjs']) {
    await mkdir(dirname(join(service, path)), { recursive: true });
    await copyFile(join(root, path), join(service, path));
  }
  npm(buildNode, ['ci', '--omit=dev', '--include=optional', '--workspace=@multivac/server', '--workspace=@multivac/contracts',
    '--ignore-scripts', '--no-bin-links', '--no-audit', '--no-fund', '--prefer-offline', `--os=${platform}`, `--cpu=${arch}`], service);
  run(buildNode, ['scripts/patch-pi-responses.mjs'], { cwd: service });
  run(buildNode, ['scripts/patch-terminals.mjs', '--server-only'], { cwd: service });
  for (const name of ['server', 'web']) {
    await cp(join(temporary, name), join(service, 'apps', name, 'dist'), { recursive: true });
  }
  await cp(join(root, 'packages/contracts/dist'), join(service, 'packages/contracts/dist'), { recursive: true });
  const internal = join(service, 'node_modules/@multivac');
  for (const name of await readdir(internal)) await rm(join(internal, name), { recursive: true });
  await cp(join(service, 'packages/contracts'), join(internal, 'contracts'), { recursive: true });
  if (platform === 'win32') await stageHelper(service, cross);
  await packagePty(service, target, buildNode, headers);
  // Pi 的终端包同时带有多平台预编译库。仅保留目标系统及架构，避免发布无关可执行文件。
  const tui = join(service, 'node_modules/@earendil-works/pi-tui/native');
  for (const os of await readdir(tui)) if (os !== platform) await rm(join(tui, os), { recursive: true });
  const binaries = join(tui, platform, 'prebuilds');
  for (const dir of await readdir(binaries)) if (dir !== target) await rm(join(binaries, dir), { recursive: true });
  for (const path of ['scripts', 'packages', 'apps/desktop', 'package-lock.json', 'node_modules/.bin', 'node_modules/.package-lock.json']) {
    await rm(join(service, path), { recursive: true, force: true });
  }
  if (!cross) {
    run(node, ['-e', `
      if (process.versions.node !== '${nodeVersion}' || process.platform !== '${platform}' || process.arch !== '${arch}') process.exit(1);
      require('sharp'); require('node:sqlite'); require('node-pty');
      if (process.platform === 'win32') require('node-pty/lib/utils').loadNativeModule('conpty');
    `], { cwd: service });
  }
  await mkdir(app);
  await writeFile(join(app, 'package.json'), JSON.stringify({ name: 'multivac', version: desktop.version, type: 'module',
    main: 'main.mjs', description: 'Multivac Desktop', author: 'Multivac', repository: 'github:shflx/multivac' }));
  for (const file of desktopScripts) await copyFile(join(source, file), join(app, file));
  const icon = join(temporary, 'multivac.png');
  const mark = await sharp(join(root, 'apps/web/public/multivac.svg')).resize(380, 380).png().toBuffer();
  await sharp({ create: { width: 512, height: 512, channels: 4, background: '#f6f8f6' } })
    .composite([{ input: mark }]).png().toFile(icon);
  return { app, runtime, service, icon };
}
