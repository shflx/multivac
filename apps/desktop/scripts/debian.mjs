import { chmod, copyFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { desktop, run } from './bundle.mjs';

const dependencies = [
  'libc6 (>= 2.39)', 'libstdc++6', 'libatomic1', 'libglib2.0-0t64', 'libnspr4', 'libnss3', 'libgtk-3-0t64',
  'libatk1.0-0t64', 'libatk-bridge2.0-0t64', 'libatspi2.0-0t64', 'libcups2t64', 'libdbus-1-3', 'libcairo2',
  'libpango-1.0-0', 'libx11-6', 'libxcomposite1', 'libxdamage1', 'libxext6', 'libxfixes3', 'libxrandr2',
  'libgbm1', 'libexpat1', 'libxcb1', 'libxkbcommon0', 'libudev1', 'libasound2t64', 'libdrm2',
  'bash', 'git', 'procps', 'lsof', 'bubblewrap (>= 0.9.0)', 'xdg-utils', 'ca-certificates',
];

// 只为管理员管理的固定安装路径声明非特权用户命名空间。不改系统开关、不安装 setuid 文件。
const profile = `abi <abi/4.0>,
include <tunables/global>
profile multivac /opt/Multivac/multivac flags=(unconfined) {
  userns,
  include if exists <local/multivac>
}
`;
const launcher = `[Desktop Entry]
Type=Application
Name=Multivac
Comment=Local workspace for conversations, projects and tasks
Comment[zh_CN]=本地对话、项目与任务工作区
Exec=/opt/Multivac/multivac
Icon=multivac
Terminal=false
Categories=Development;
StartupWMClass=Multivac
`;

export async function debian({ temporary, appOut, icon, candidate, local }) {
  const base = join(temporary, 'deb');
  const write = async (path, text) => {
    const file = join(base, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  };
  await mkdir(join(base, 'opt'), { recursive: true });
  await rename(appOut, join(base, 'opt/Multivac'));
  const logo = join(base, 'usr/share/icons/hicolor/512x512/apps/multivac.png');
  await mkdir(dirname(logo), { recursive: true });
  await copyFile(icon, logo);
  await write('usr/share/applications/multivac.desktop', launcher);
  await write('DEBIAN/control', `Package: multivac
Version: ${desktop.version}${local ? '~local1' : ''}
Architecture: amd64
Section: devel
Priority: optional
Maintainer: Multivac <noreply@github.com>
Homepage: https://github.com/shflx/multivac
Depends: ${dependencies.join(', ')}
Recommends: fonts-noto-cjk
Description: Local Multivac desktop workspace
 Includes the desktop application, a private Node runtime and the local service.
`);
  await write('etc/apparmor.d/multivac', profile);
  await write('DEBIAN/conffiles', '/etc/apparmor.d/multivac\n');
  for (const [script, action, option] of [['postinst', 'configure', '-r'], ['prerm', 'remove', '-R']]) {
    await write('DEBIAN/' + script, `#!/bin/sh
set -e
if [ "$1" = "${action}" ] && [ -r /etc/apparmor.d/multivac ] && command -v apparmor_parser >/dev/null && command -v aa-enabled >/dev/null && aa-enabled; then
  apparmor_parser ${option} /etc/apparmor.d/multivac || echo "Multivac: check the AppArmor profile before launch." >&2
fi
exit 0
`);
    await chmod(join(base, 'DEBIAN', script), 0o755);
  }
  // 构建机可能设置 umask 077。安装后的普通用户必须能读取资源和执行运行时。
  run('chmod', ['-R', 'u=rwX,go=rX', base]);
  run('dpkg-deb', ['--build', '--root-owner-group', '-Zzstd', '-z12', '--threads-max=2', base, candidate]);
}
