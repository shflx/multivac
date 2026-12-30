import { spawn } from 'node:child_process';
import { posix, win32 } from 'node:path';

const startupErrors = {
  DATA_DIR_EMPTY_INHERITED: '默认数据目录为空，但其他帐户可以通过继承的权限读取该目录。',
  DATA_DIR_PERMISSIONS: '无法验证 Windows 数据目录的所有者或权限。请确认目录属于当前用户，仅本人、系统和管理员有访问权限。已有数据请先备份，也可以用 MULTIVAC_DATA_DIR 指定新的专用目录。',
  DATA_DIR_IN_USE: '数据目录已被另一个 Multivac 服务占用。请先停止旧服务，再重新打开 App。',
  EADDRINUSE: '服务端口已被占用。请先释放端口，再重新打开 App。Multivac 不会连接占用该端口的进程。',
  STARTUP_FAILED: '服务无法初始化。请检查运行配置和数据目录的访问权限。',
};

export function localServiceOrigin(message, pid) {
  if (message?.type !== 'multivac.ready' || message.pid !== pid ||
      typeof message.instanceId !== 'string' || !/^[0-9a-f]{24}$/u.test(message.instanceId)) return null;
  const { address, family, port } = message.address ?? {};
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (family === 'IPv4' && ['0.0.0.0', '127.0.0.1'].includes(address)) return `http://127.0.0.1:${port}`;
  if (family === 'IPv6' && ['::', '::1'].includes(address)) return `http://[::1]:${port}`;
  return null;
}

export function serviceEnvironment(environment, home, node, remoteRequested, platform = process.platform) {
  const windows = platform === 'win32';
  const path = windows ? win32 : posix;
  const env = {};
  const paths = [path.dirname(node)];
  for (const [name, value] of Object.entries(environment)) {
    // Windows 环境键不区分大小写。必须在传给 spawn 之前消除重复键与预加载选项。
    const key = windows ? name.toUpperCase() : name;
    if (key === 'PATH') paths.push(...(value ?? '').split(path.delimiter));
    else if (!['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH', 'MULTIVAC_MODE', 'MULTIVAC_INSTALL_DIR'].includes(key)
      && !(remoteRequested && key === 'MULTIVAC_REMOTE_ENABLED')) env[name] = value;
  }
  if (windows) {
    // 只认可桌面入口选择的随包运行时布局，不继承外部指定的安装位置。
    const install = path.resolve(node, '../../../..');
    if (path.relative(install, node).toLowerCase() === 'resources\\runtime\\bin\\node.exe') {
      env.MULTIVAC_INSTALL_DIR = install;
    }
    const system = environment.SystemRoot ?? environment.SYSTEMROOT ?? 'C:\\Windows';
    paths.push(path.join(system, 'System32'), system);
  } else {
    paths.push(path.join(home, '.local/bin'));
    if (platform === 'darwin') paths.push('/opt/homebrew/bin', '/opt/homebrew/sbin');
    paths.push('/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin');
  }
  const local = value => windows ? /^[a-z]:[\\/]/iu.test(value) : path.isAbsolute(value);
  env.PATH = [...new Set(paths.filter(local))].join(path.delimiter);
  env.MULTIVAC_MODE = 'production';
  if (remoteRequested) env.MULTIVAC_REMOTE_ENABLED = '1';
  return env;
}

export function launchService({ node, entry, home, environment, startupTimeout = 60_000, initializeEmptyDirectory = false }) {
  const args = [entry, '--mode=production', '--parent-ipc'];
  if (initializeEmptyDirectory) args.push('--initialize-empty-data-directory');
  const child = spawn(node, args, {
    cwd: home, env: environment, windowsHide: true,
    // CLI 会在启动终端显示远程 token，桌面端不采集或转发其输出。
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  let outcome = null;
  const exited = new Promise(resolve => {
    const complete = (code, signal) => {
      if (outcome) return;
      outcome = { code, signal };
      resolve(outcome);
    };
    // 只有 IPC、没有输出管道。主动 disconnect 后不能依靠 stdio 的 close 判断进程是否已退出。
    child.once('exit', complete);
    child.once('error', () => {
      if (!child.pid) complete(-1, null); // spawn 失败时没有 exit。
    });
  });
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('未在时限内收到服务就绪回执。')), startupTimeout);
    const finish = (error, value) => {
      clearTimeout(timer);
      child.off('message', onMessage);
      if (error) reject(error);
      else resolve(value);
    };
    const onMessage = message => {
      if (message?.type === 'multivac.startup-error') {
        const code = typeof message.code === 'string' && Object.hasOwn(startupErrors, message.code) ? message.code : 'STARTUP_FAILED';
        finish(Object.assign(new Error(startupErrors[code]), { code }));
      } else if (message?.type === 'multivac.ready') {
        const origin = localServiceOrigin(message, child.pid);
        if (origin) finish(null, { origin, instanceId: message.instanceId });
        else finish(new Error('服务没有返回本机可用的监听地址。请检查远程监听配置。'));
      }
    };
    child.on('message', onMessage);
    child.on('error', () => finish(new Error('无法启动或控制 Multivac 服务。请检查安装是否完整。')));
    void exited.then(() => finish(new Error('Multivac 服务在就绪前退出。')));
  });
  return {
    ready, exited,
    get running() { return outcome === null; },
    async stop(timeout = 20_000) {
      if (outcome) return outcome;
      // Windows 会把 SIGTERM 变成强制结束。断开 IPC 触发服务端统一的收尾流程。
      if (child.connected) child.disconnect();
      let timer;
      try {
        return await Promise.race([exited, new Promise(resolve => { timer = setTimeout(() => resolve(null), timeout); })]);
      } finally { clearTimeout(timer); }
    },
  };
}
