import { createServer } from 'vite';

// Vite 有独立的父通道。终止等待只针对本进程的打包器，不强杀 API 服务。
let server, closing;
let stopping = false;
function stop() {
  stopping = true;
  if (!server || closing) return;
  const timeout = setTimeout(() => process.exit(1), 10_000);
  timeout.unref();
  closing = server.close().then(() => process.exit(0), error => {
    console.error(error.message);
    process.exit(1);
  });
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
if (process.connected) process.once('disconnect', stop);
else if (process.argv.includes('--parent-ipc') || process.send) stop();

try {
  server = await createServer();
  if (!stopping) await server.listen();
  if (stopping) stop();
  else server.printUrls();
} catch (error) {
  if (!stopping) {
    console.error(error.message);
    process.exit(1);
  }
}
