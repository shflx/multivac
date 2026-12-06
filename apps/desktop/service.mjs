import { spawn } from 'node:child_process';
import { delimiter, dirname, isAbsolute, join } from 'node:path';

const startupErrors = {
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

export function serviceEnvironment(environment, home, node, remoteRequested) {
  const env = { ...environment, MULTIVAC_MODE: 'production' };
  if (remoteRequested) env.MULTIVAC_REMOTE_ENABLED = '1';
  // 无需运行用户 shell 的启动脚本。绝对 PATH 可额外提供其他已安装 CLI。
  const paths = [dirname(node), ...(env.PATH ?? '').split(delimiter), join(home, '.local/bin'),
    '/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  env.PATH = [...new Set(paths.filter(isAbsolute))].join(delimiter);
  // 使用标准 Node 的默认加载行为，而不是把 Electron 标志或用户预加载脚本带入服务。
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  return env;
}

export function launchService({ node, entry, home, environment, startupTimeout = 60_000 }) {
  const child = spawn(node, [entry, '--mode=production'], {
    cwd: home, env: environment,
    // CLI 会在启动终端显示远程 token，桌面端不采集或转发其输出。
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  let outcome = null;
  const exited = new Promise(resolve => child.once('close', (code, signal) => {
    outcome = { code, signal };
    resolve(outcome);
  }));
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
        finish(new Error(Object.hasOwn(startupErrors, message.code) ? startupErrors[message.code] : startupErrors.STARTUP_FAILED));
      } else if (message?.type === 'multivac.ready') {
        const origin = localServiceOrigin(message, child.pid);
        if (origin) finish(null, { origin, instanceId: message.instanceId });
        else finish(new Error('服务没有返回本机可用的监听地址。请检查远程监听配置。'));
      }
    };
    child.on('message', onMessage);
    child.on('error', () => finish(new Error('无法启动或控制 Multivac 服务。请检查安装是否完整。')));
    child.once('close', () => finish(new Error('Multivac 服务在就绪前退出。')));
  });
  return {
    ready, exited,
    get running() { return outcome === null; },
    async stop(timeout = 20_000) {
      if (outcome) return outcome;
      child.kill('SIGTERM');
      let timer;
      try {
        return await Promise.race([exited, new Promise(resolve => { timer = setTimeout(() => resolve(null), timeout); })]);
      } finally { clearTimeout(timer); }
    },
  };
}
