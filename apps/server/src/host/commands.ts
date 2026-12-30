import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

export const windowsHelper = fileURLToPath(new URL('../../native/windows/dist/multivac-host.exe', import.meta.url));

export function executable(path: string): boolean {
  try { accessSync(path, constants.X_OK); return statSync(path).isFile(); }
  catch { return false; }
}

/** 只从配置或安装目录寻找 Git，不查项目 cwd、where.exe 或 cmd.exe。 */
export function windowsGit(env: NodeJS.ProcessEnv = process.env, exists = executable) {
  const programFiles = env.ProgramFiles ?? env.PROGRAMFILES;
  const roots = env.MULTIVAC_GIT_ROOT ? [env.MULTIVAC_GIT_ROOT] : [
    programFiles && win32.join(programFiles, 'Git'),
    env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, 'Programs', 'Git'),
  ];
  for (const root of roots) {
    if (!root || !/^[A-Za-z]:[\\/]/u.test(root)) continue;
    const bash = win32.join(root, 'bin', 'bash.exe');
    if (!exists(bash)) continue;
    // cmd/git.exe 是会派生进程的包装器。直接使用安装目录内的运行时。
    for (const runtime of ['ucrt64', 'mingw64']) {
      const git = win32.join(root, runtime, 'bin', 'git.exe');
      if (exists(git)) return { git, bash };
    }
  }
  return null;
}

export function systemGit(): string | null {
  if (process.platform === 'win32') return windowsGit()?.git ?? null;
  if (process.platform === 'darwin') {
    try {
      const git = join(realpathSync('/var/select/developer_dir'), 'usr/bin/git');
      return executable(git) ? git : null;
    } catch { return null; }
  }
  return ['/usr/bin/git', '/usr/local/bin/git'].find(executable) ?? null;
}

/** 只启动原生 exe。npm 和 npx 通过同目录的 Node 入口运行，保留参数边界。 */
export function windowsProgram(command: string, args: readonly string[], path = process.env.PATH ?? '', exists = executable) {
  if (!command || command.includes('\0')) return null;
  const absolute = /^[A-Za-z]:[\\/]/u.test(command);
  if (!absolute && /[\\/:]/u.test(command)) return null;
  const name = win32.basename(command);
  if (!name || /[<>:"|?*]|[. ]$/u.test(name)) return null;
  const directories = absolute ? [win32.dirname(command)] : path.split(';').filter(root => /^[A-Za-z]:[\\/]/u.test(root));
  for (const root of directories) {
    if (/^(npm|npx)(\.cmd)?$/iu.test(name)) {
      const program = win32.join(root, 'node.exe');
      const entry = win32.join(root, 'node_modules', 'npm', 'bin', name.slice(0, 3).toLowerCase() + '-cli.js');
      if (exists(program) && exists(entry)) return { program, args: [entry, ...args] };
      continue;
    }
    const program = win32.join(root, /\.exe$/iu.test(name) ? name : name + '.exe');
    if (exists(program)) return { program, args: [...args] };
  }
  return null;
}

export function hasProcessHost(): boolean {
  switch (process.platform) {
    case 'win32': return process.arch === 'x64' && executable(windowsHelper);
    case 'linux':
      try { accessSync('/proc/self/stat', constants.R_OK); return true; } catch { return false; }
    case 'darwin': return executable('/bin/ps');
    default: return false;
  }
}
export function workspaceShell(): string | null {
  if (!hasProcessHost()) return null;
  if (process.platform === 'win32') return windowsGit()?.bash ?? null;
  return executable('/bin/bash') ? '/bin/bash' : null;
}

export function requireWorkspaceShell(): string {
  const path = workspaceShell();
  if (!path) throw new Error(process.platform === 'win32'
    ? '开发命令需要 Git for Windows 和 Windows 进程监护器，请核对安装后重试。'
    : '开发命令需要 bash 和可核对进程身份的系统接口，请检查系统工具。');
  return path;
}

/** 工作命令和 MCP 只继承允许的系统变量，Windows 的环境键不区分大小写。 */
export function sessionEnvironment(source = process.env, platform = process.platform): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const keys = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'SHELL', 'USER', 'LOGNAME', 'TERM'];
  if (platform === 'win32') {
    keys.push('SYSTEMROOT', 'WINDIR', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'PATHEXT',
      'PROGRAMFILES', 'PROGRAMDATA', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME');
  }
  for (const [key, value] of Object.entries(source)) {
    const name = platform === 'win32' ? key.toUpperCase() : key;
    if (value && keys.includes(name)) env[name] = value;
  }
  if (platform === 'win32') {
    if (env.SYSTEMROOT && win32.isAbsolute(env.SYSTEMROOT)) env.COMSPEC = win32.join(env.SYSTEMROOT, 'System32', 'cmd.exe');
    if (!env.HOME && env.USERPROFILE) env.HOME = env.USERPROFILE;
  }
  return env;
}

export function systemEnvironment(): NodeJS.ProcessEnv {
  if (process.platform !== 'win32') return { PATH: '/usr/bin:/bin' };
  const { SYSTEMROOT, TEMP, TMP } = sessionEnvironment();
  if (!SYSTEMROOT || !isAbsolute(SYSTEMROOT)) throw new Error('Windows 系统目录不可用。');
  return { SYSTEMROOT, WINDIR: SYSTEMROOT, TEMP, TMP, PATH: join(SYSTEMROOT, 'System32') };
}
