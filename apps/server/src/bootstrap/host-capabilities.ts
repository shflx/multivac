import type { HostCapabilities, HostCapability } from '@multivac/contracts';
import { hasProcessHost, systemGit, workspaceShell } from '../host/commands.js';
import { restrictedAvailable } from '../host/isolation-probes.js';
import { listenerTool } from '../host/processes.js';
import { terminalUnavailable } from '../host/pty.js';
import { fileManagerAvailable } from '../application/system-file-reveal.js';

function capability(id: HostCapability['id'], label: string, available: boolean, reason: string, suggestion: string): HostCapability {
  return { id, label, available, reason: available ? null : reason, suggestion: available ? null : suggestion };
}

export async function hostCapabilities(): Promise<HostCapabilities> {
  const platform = process.platform === 'win32' ? 'Windows' : process.platform === 'linux' ? 'Linux'
    : process.platform === 'darwin' ? 'macOS' : 'other';
  const windows = platform === 'Windows';
  const processHost = hasProcessHost(), shell = !!workspaceShell(), terminal = terminalUnavailable();
  const git = !!systemGit();
  const [read, write, skill] = await Promise.all([restrictedAvailable('git'), restrictedAvailable('git-write'), restrictedAvailable('skill')]);
  const processHint = windows ? '检查 Windows 11、本机助手和 Git for Windows。' : '检查 Bash、ps 和进程表访问权限。';
  const isolationHint = windows ? '检查本机助手、AppContainer 策略和本地 NTFS 临时目录。'
    : platform === 'Linux' ? '安装 bubblewrap，检查非特权用户命名空间和 AppArmor 授权。' : '检查系统沙箱和开发工具。';
  const gitHint = git ? isolationHint : windows ? '安装 Git for Windows，或设置 MULTIVAC_GIT_ROOT。' : '安装系统 Git 和开发工具。';
  return { version: 1, platform, arch: process.arch, capabilities: [
    capability('workspace', '项目工作区', shell, '开发命令后端不可用。', processHint),
    capability('storage', '本地数据存储', true, '', ''),
    capability('bash', '开发命令', shell, '缺少 Bash 或进程监护。', processHint),
    capability('ports', '回环端口检测', processHost && (windows || !!listenerTool()), '无法核对监听端口归属。', windows ? processHint : '安装系统 lsof。'),
    capability('mcpStdio', '本机 MCP 服务', processHost, '无法监护 stdio 进程。', processHint),
    capability('gitRead', '只读 Git', read, git ? '隔离读取验证失败。' : '未检测到 Git。', gitHint),
    capability('gitCommit', '受控 Git 提交', read && write, git ? '受限仓库读写验证失败。' : '未检测到 Git。', gitHint),
    capability('skill', 'Skill 附属脚本', skill, '隔离脚本验证失败。', isolationHint),
    capability('terminal', '项目终端', !terminal, terminal ?? '', '检查系统 Shell 与 node-pty 后重启服务。'),
    capability('fileManager', '系统文件管理器', fileManagerAvailable(), '无法调用桌面文件管理器。',
      platform === 'Linux' ? '在图形桌面登录并安装 xdg-utils。' : '检查本机桌面和安装组件。'),
  ] };
}
