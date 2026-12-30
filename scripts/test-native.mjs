import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// 单独的本机验收入口。必需能力或夹具缺失时显式失败，不靠普通套件的平台跳过判断发布条件。
const cwd = fileURLToPath(new URL('../apps/server/', import.meta.url));
const platform = process.platform;
if (!(platform === 'darwin' && process.arch === 'arm64' ||
    ['win32', 'linux'].includes(platform) && process.arch === 'x64')) throw new Error('此平台不在桌面验收矩阵中。');
const cases = ['native/acceptance.ts', 'platform-processes.test.ts', 'platform-task-directory.test.ts',
  'skill-resources.test.ts', 'service-entry.test.ts'];
if (platform === 'win32') cases.push('platform-storage.test.ts', 'platform-install-root.test.ts', 'windows-working-copy.test.ts');
if (platform === 'linux') cases.push('linux-process-tracker.test.ts');
execFileSync(process.execPath, ['--import', 'tsx', '--test', '--test-concurrency=1', ...cases.map(name => `tests/${name}`)],
  { cwd, env: { ...process.env, PI_OFFLINE: '1' }, stdio: 'inherit', windowsHide: true });
