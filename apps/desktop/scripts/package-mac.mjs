import { access, copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Arch, build, Platform } from 'electron-builder';
import { desktop, desktopScripts, electronDir, run, sha256, source, stageBundle } from './bundle.mjs';

const local = process.argv.includes('--local');
const identity = process.env.MULTIVAC_SIGN_IDENTITY?.trim();
const profile = process.env.MULTIVAC_NOTARY_PROFILE?.trim();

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
  const electronDist = join(electronDir, 'dist');
  await access(join(electronDist, 'Electron.app/Contents/MacOS/Electron'));

  // 每次构建用新的隔离根，失败不会留下同名的“已公证”发布件。
  const output = join(source, 'dist');
  await mkdir(output, { recursive: true });
  const stage = await mkdtemp(join(output, local ? 'local-arm64-' : 'release-arm64-'));
  const temporary = join(stage, 'staging');
  const { app, service, runtime, icon } = await stageBundle(temporary, 'darwin', 'arm64');

  await build({ projectDir: source, targets: Platform.MAC.createTarget(['dir'], Arch.arm64), publish: 'never', config: {
    appId: 'com.multivac.desktop', productName: 'Multivac', electronVersion: desktop.devDependencies.electron,
    electronDist, asar: true, npmRebuild: false, forceCodeSigning: true,
    directories: { app, output: stage }, files: [...desktopScripts, 'package.json'],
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
