import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { waitForServerReady } from './dev-readiness.mjs';
import { resolveRuntimeConfig, runtimeEnvironment } from '../apps/server/src/runtime-config.ts';

const config = resolveRuntimeConfig(process.env, 'development');
const environment = runtimeEnvironment(config);
environment.MULTIVAC_REMOTE_ENABLED ??= '1';
console.log(`Multivac ${config.mode}: API ${config.port}, 页面 http://127.0.0.1:${config.webPort}, 数据 ${config.dataDir}, 工作根 ${config.workRoot}`);

const children = new Set();
let stopping = false;

function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  // Windows 上 SIGTERM 会直接结束目标进程。断开父通道，由各自的生命周期回收资源。
  for (const child of children) if (child.connected) child.disconnect();
}

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop());
if (process.connected) process.once('disconnect', () => stop());

function launch(directory, entry, execArgv = []) {
  const cwd = new URL(`../apps/${directory}/`, import.meta.url);
  const child = fork(fileURLToPath(new URL(entry, cwd)), ['--parent-ipc'], {
    cwd: fileURLToPath(cwd), execArgv, env: environment, stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
  });
  children.add(child);
  child.on('error', error => {
    console.error(error.message);
    stop(1);
  });
  child.once('exit', code => {
    children.delete(child);
    if (!stopping) stop(code ?? 1);
    else if (code) process.exitCode = code;
  });
  return child;
}

try {
  const server = launch('server', 'src/main.ts', ['--import', 'tsx']);
  await waitForServerReady(server);
  if (!stopping) launch('web', 'scripts/dev.mjs');
} catch (error) {
  if (!stopping) {
    console.error(error.message);
    stop(1);
  }
}
