// 原生构建负责正式交付，交叉构建只允许 Linux x64 生成 Windows 本地试装件。
export function desktopPackageTarget([platform, ...flags], host = process) {
  const local = flags.includes('--local');
  const cross = flags.includes('--cross');
  const win = platform === 'win32';
  const withInstaller = flags.includes('--with-installer');
  if (flags.some(flag => !['--local', '--cross', '--with-installer'].includes(flag))) {
    throw new Error('未知打包选项。可用选项为 --local、--cross、--with-installer。');
  }
  const supportedHost = cross ? win && local && host.platform === 'linux' : platform === host.platform;
  if (host.arch !== 'x64' || !['win32', 'linux'].includes(platform) || !supportedHost) {
    throw new Error('使用对应的 x64 原生系统构建。仅 Linux 上的 Windows 试装包可显式使用 --local --cross。');
  }
  if (withInstaller && !cross) throw new Error('--with-installer 只用于交叉构建。Windows 原生构建默认生成安装程序。');
  if (win && !local && !host.env.CSC_LINK && !host.env.WIN_CSC_LINK) {
    throw new Error('Windows 发布包需要配置代码签名。仅本机试装请显式传 --local。');
  }
  return { platform, win, local, cross, installer: win && (!cross || withInstaller) };
}

/** 原生构建与交叉试装共用目录向导。升级沿用安装记录，卸载保留独立的用户数据。 */
export function windowsInstallerOptions(base, cross) {
  return {
    oneClick: false, perMachine: false, allowToChangeInstallationDirectory: true,
    include: 'scripts/installer.nsh', artifactName: `${base}.exe`, deleteAppDataOnUninstall: false,
    // 本地交叉试装不支持自动更新。使安装版与 ZIP 使用相同的应用文件。
    ...(cross ? { differentialPackage: false, packElevateHelper: false } : {}),
  };
}
