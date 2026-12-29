import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Arch, build, Platform } from 'electron-builder';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const source = join(root, 'apps/desktop');
const require = createRequire(import.meta.url);
const local = process.argv.includes('--local');
const identity = process.env.MULTIVAC_SIGN_IDENTITY?.trim();
const profile = process.env.MULTIVAC_NOTARY_PROFILE?.trim();
const nodeVersion = '22.23.5';
const nodeSHA256 = 'e7131995759b61a0170b646010d2ad35a5d37b4cb0d471f3e8317eac6f742f3d';

function run(command, args, options = {}) {
  return execFileSync(command, args, { stdio: 'inherit', ...options });
}

async function sha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

function notarize(path) {
  const response = run('xcrun', ['notarytool', 'submit', path, '--keychain-profile', profile, '--wait', '--output-format', 'json'],
    { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' });
  const result = JSON.parse(response);
  console.log(`Apple 公证：${result.status} (${result.id})`);
  if (result.status !== 'Accepted') throw new Error('Apple 未接受该制品的公证申请。');
}

async function packageMac() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('此入口仅支持 macOS arm64 构建主机。');
  if (!local && (!identity?.startsWith('Developer ID Application: ') || !profile)) {
    throw new Error('发布构建需要 MULTIVAC_SIGN_IDENTITY（完整 Developer ID Application 名称）与 MULTIVAC_NOTARY_PROFILE。仅本机试装请显式传 --local。');
  }
  if (!local) {
    const identities = run('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
    if (!identities.includes(`"${identity}"`)) throw new Error('当前钥匙串中没有匹配的有效 Developer ID Application 身份。');
  }
  const electronDir = dirname(require.resolve('electron/package.json'));
  const electronDist = join(electronDir, 'dist');
  await access(join(electronDist, 'Electron.app/Contents/MacOS/Electron'));
  const desktop = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));

  // 每次构建用新的隔离根，失败不会留下同名的“已公证”发布件。
  const output = join(source, 'dist');
  await mkdir(output, { recursive: true });
  const stage = await mkdtemp(join(output, local ? 'local-arm64-' : 'release-arm64-'));
  const temporary = join(stage, 'staging');
  const app = join(temporary, 'app');
  const service = join(temporary, 'service');
  const runtime = join(temporary, 'runtime');
  await mkdir(app, { recursive: true });
  await mkdir(service);
  await mkdir(join(runtime, 'bin'), { recursive: true });

  const nodeRelease = `node-v${nodeVersion}-darwin-arm64`;
  const tar = join(temporary, `${nodeRelease}.tar.gz`);
  run('curl', ['--fail', '--silent', '--show-error', '--location', '--retry', '2', '--output', tar,
    `https://nodejs.org/dist/v${nodeVersion}/${nodeRelease}.tar.gz`]);
  if (await sha256(tar) !== nodeSHA256) throw new Error('随包 Node.js 下载校验失败。');
  run('tar', ['-xzf', tar, '-C', temporary, `${nodeRelease}/bin/node`, `${nodeRelease}/LICENSE`]);
  await copyFile(join(temporary, nodeRelease, 'bin/node'), join(runtime, 'bin/node'));
  await copyFile(join(temporary, nodeRelease, 'LICENSE'), join(runtime, 'LICENSE'));
  const packageNode = join(runtime, 'bin/node');
  run(packageNode, ['--version']);
  run('npm', ['run', 'build'], { cwd: root });

  // 独立安装固定锁文件里的生产依赖；不复制开发机的 node_modules 或任何用户数据。
  const manifests = ['package.json', 'package-lock.json', 'apps/desktop/package.json', 'apps/server/package.json',
    'apps/web/package.json', 'packages/contracts/package.json', 'scripts/patch-pi-responses.mjs', 'scripts/patch-terminals.mjs'];
  for (const path of manifests) {
    await mkdir(dirname(join(service, path)), { recursive: true });
    await copyFile(join(root, path), join(service, path));
  }
  run('npm', ['ci', '--omit=dev', '--include=optional', '--workspace=@multivac/server', '--workspace=@multivac/contracts',
    '--ignore-scripts', '--no-audit', '--no-fund', '--cache', join(root, '.tmp/npm-cache')], { cwd: service,
    env: { ...process.env, PATH: `${dirname(packageNode)}:${process.env.PATH ?? ''}` } });
  run(packageNode, ['scripts/patch-pi-responses.mjs'], { cwd: service });
  run(packageNode, ['scripts/patch-terminals.mjs', '--server-only'], { cwd: service });
  for (const dir of ['apps/server/dist', 'apps/web/dist', 'packages/contracts/dist']) {
    await cp(join(root, dir), join(service, dir), { recursive: true });
  }
  // 避免依赖打包器对 workspace 符号链接的处理方式；只保留运行时需要的合约包。
  const internal = join(service, 'node_modules/@multivac');
  for (const name of await readdir(internal)) await rm(join(internal, name), { recursive: true });
  await cp(join(service, 'packages/contracts'), join(internal, 'contracts'), { recursive: true });
  const prebuilds = join(service, 'node_modules/node-pty/prebuilds');
  for (const dir of await readdir(prebuilds)) if (dir !== 'darwin-arm64') await rm(join(prebuilds, dir), { recursive: true });
  await Promise.all(['scripts', 'packages', 'apps/desktop', 'package-lock.json', 'node_modules/.bin', 'node_modules/.package-lock.json'].map(path => rm(join(service, path), { recursive: true })));

  await writeFile(join(app, 'package.json'), JSON.stringify({ name: 'multivac', version: desktop.version, type: 'module', main: 'main.mjs',
    description: 'Multivac Desktop' }));
  for (const file of ['main.mjs', 'preload.cjs', 'service.mjs']) await copyFile(join(source, file), join(app, file));

  const { default: sharp } = await import('sharp');
  const icon = join(temporary, 'multivac.png');
  const mark = await sharp(join(root, 'apps/web/public/multivac.svg')).resize(380, 380).png().toBuffer();
  await sharp({ create: { width: 512, height: 512, channels: 4, background: '#f6f8f6' } })
    .composite([{ input: mark }]).png().toFile(icon);

  await build({ projectDir: source, targets: Platform.MAC.createTarget(['dir'], Arch.arm64), publish: 'never', config: {
    appId: 'com.multivac.desktop', productName: 'Multivac', electronVersion: desktop.devDependencies.electron,
    electronDist, asar: true, npmRebuild: false, forceCodeSigning: true,
    directories: { app, output: stage }, files: ['main.mjs', 'preload.cjs', 'service.mjs', 'package.json'],
    // 打包器默认忽略额外资源下的 node_modules；签名前原样复制服务和标准 Node。
    afterPack: async ({ appOutDir }) => {
      const resources = join(appOutDir, 'Multivac.app/Contents/Resources');
      run('ditto', [service, join(resources, 'service')]);
      run('ditto', [runtime, join(resources, 'runtime')]);
    },
    mac: { icon, identity: local ? '-' : identity.slice('Developer ID Application: '.length), type: 'distribution',
      hardenedRuntime: !local, notarize: false,
      binaries: ['Contents/Resources/runtime/bin/node', 'Contents/Resources/service/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper'] },
  } });
  const builtApp = join(stage, 'mac-arm64/Multivac.app');
  run('codesign', ['--verify', '--deep', '--strict', builtApp]);
  if (!local) {
    const zip = join(temporary, 'Multivac.zip');
    run('ditto', ['-c', '-k', '--keepParent', builtApp, zip]);
    notarize(zip);
    run('xcrun', ['stapler', 'staple', builtApp]);
    run('xcrun', ['stapler', 'validate', builtApp]);
  }
  const volume = join(temporary, 'volume');
  await mkdir(volume);
  run('ditto', [builtApp, join(volume, 'Multivac.app')]);
  await symlink('/Applications', join(volume, 'Applications'));
  const name = `Multivac-${desktop.version}-arm64${local ? '-local' : ''}.dmg`;
  const candidate = join(temporary, name);
  run('hdiutil', ['create', '-volname', 'Multivac', '-srcfolder', volume, '-format', 'UDZO', candidate]);
  if (!local) {
    run('codesign', ['--sign', identity, '--timestamp', candidate]);
    notarize(candidate);
    run('xcrun', ['stapler', 'staple', candidate]);
    run('xcrun', ['stapler', 'validate', candidate]);
    run('codesign', ['--verify', candidate]);
  }
  const outputImage = join(stage, name);
  await copyFile(candidate, outputImage);
  const hash = await sha256(outputImage);
  await writeFile(`${outputImage}.sha256`, `${hash}  ${name}\n`);
  await rm(temporary, { recursive: true });
  console.log(`${local ? '仅本机测试（ad hoc，未公证）' : 'Developer ID 签名与公证通过'}：${outputImage}\nSHA-256：${hash}`);
}

await packageMac();
