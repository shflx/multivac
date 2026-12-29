import { once } from 'node:events';
import { APP_NAME } from '@multivac/contracts';
import { createMultivacApplication } from './bootstrap/application.js';
import { resolveMode, resolveRuntimeConfig, runtimeEnvironment } from './runtime-config.js';
import { DataDirectoryInUseError, lockDataDirectory } from './storage/data-directory-lock.js';
import { WindowsDataDirectoryError } from './host/paths.js';
import { remoteTokenPath } from './storage/remote-access-token.js';

function reply(message: object): void {
  if (process.connected) process.send?.(message, () => {});
}

async function main(): Promise<void> {
  // 模块加载期间父窗口可能已经退出。此时不创建数据目录，也不能留下无人持有的服务。
  if (process.argv.includes('--parent-ipc') && !process.connected) return;
  const modeArgument = process.argv.find(argument => argument.startsWith('--mode='));
  const config = resolveRuntimeConfig(process.env, modeArgument ? resolveMode(modeArgument.slice('--mode='.length)) : undefined);
  const initializeEmpty = process.connected && process.argv.includes('--parent-ipc') && process.argv.includes('--initialize-empty-data-directory');
  const unlock = lockDataDirectory(config.dataDir, initializeEmpty);
  const application = createMultivacApplication(runtimeEnvironment(config));
  const { server } = application;
  const remote = application.remoteAccess.settings();
  const host = remote.enabled ? remote.host : '127.0.0.1';

  let stopRequested = false;
  let started = false;
  let closing: Promise<void> | undefined;
  function close(): Promise<void> {
    return closing ??= (async () => {
      try {
        try {
          await new Promise<void>((resolve, reject) => {
            // 即使未监听，仍调用包装后的 close 释放事件流和升级连接。
            server.close(error => {
              if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
              else resolve();
            });
            server.closeAllConnections();
          });
        } finally {
          await application.close();
        }
        unlock();
      } catch (error) {
        console.error('应用退出清理失败：', error);
        process.exitCode = 1;
      } finally {
        if (process.connected) process.disconnect?.();
      }
    })();
  }
  function requestStop(): void {
    stopRequested = true;
    if (started) void close();
  }
  process.on('SIGINT', requestStop);
  process.on('SIGTERM', requestStop);
  if (process.connected) process.once('disconnect', requestStop);

  try {
    await application.ready;
    if (stopRequested) { await close(); return; }
    const listening = once(server, 'listening');
    server.listen(config.port, host);
    await listening;
    started = true;
    if (stopRequested) { await close(); return; }

    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('无法确认服务监听地址。');
    const displayHost = address.family === 'IPv6' ? `[${address.address}]` : address.address;
    console.log(`${APP_NAME} ${config.mode} [${config.instanceId}] server: http://${displayHost}:${address.port}`);
    console.log(`数据目录：${config.dataDir}；工作根：${config.workRoot}`);
    if (remote.enabled) {
      console.log('远程对话入口已启用，需要访问 token 登录。');
      if (!process.env.MULTIVAC_REMOTE_TOKEN) {
        // 自动凭据仅在 CLI 启动终端展示；桌面端不转发子进程输出。
        console.log(`远程访问 token：${remote.token}`);
        console.log(`token 已保存至 ${remoteTokenPath(application.paths.dataDir)}，下次启动将复用。`);
      } else {
        console.log('访问 token 使用 MULTIVAC_REMOTE_TOKEN 中的手动配置值。');
      }
    } else {
      console.log('远程对话入口未启用；设置 MULTIVAC_REMOTE_ENABLED=1 后启动，自动 token 才会生成并显示。');
    }
    reply({ type: 'multivac.ready', address, instanceId: config.instanceId, pid: process.pid });
  } catch (error) {
    reportStartupError(error);
    await close();
  }
}

function reportStartupError(error: unknown): void {
  const inUse = error instanceof DataDirectoryInUseError;
  const portInUse = (error as NodeJS.ErrnoException)?.code === 'EADDRINUSE';
  const code = inUse ? 'DATA_DIR_IN_USE' : portInUse ? 'EADDRINUSE' :
    error instanceof WindowsDataDirectoryError ? (error.canInitialize ? 'DATA_DIR_EMPTY_INHERITED' : 'DATA_DIR_PERMISSIONS') : 'STARTUP_FAILED';
  if (inUse) console.error(error.message);
  else if (portInUse) console.error('监听端口已被占用，不会连接现有进程：', error);
  else console.error('Multivac 启动失败：', error);
  reply({ type: 'multivac.startup-error', code });
  process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  reportStartupError(error);
  // 配置错误或应用尚未构建完成，没有可调用的清理入口。
  if (process.connected) process.disconnect?.();
}
