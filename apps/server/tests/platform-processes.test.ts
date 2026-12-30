import test from 'node:test';
import assert from 'node:assert/strict';
import { isMcpEnvironmentValue } from '@multivac/contracts';
import { sessionEnvironment, windowsGit, windowsProgram } from '../src/host/commands.js';

test('Windows Git Bash 与直接运行的 Git 固定来自同一安装，不查找 cwd 或 WSL', () => {
  const root = 'C:\\应用 目录\\Git';
  const bash = root + '\\bin\\bash.exe', git = root + '\\mingw64\\bin\\git.exe';
  const exists = (path: string) => [git, bash].includes(path);
  assert.deepEqual(windowsGit({ MULTIVAC_GIT_ROOT: root }, exists), { bash, git });
  assert.equal(windowsGit({ PATH: root, MULTIVAC_GIT_ROOT: '.' }, () => true), null);
  assert.equal(windowsGit({ MULTIVAC_GIT_ROOT: root }, path => path === bash), null);
});

test('Windows MCP 按 argv 调用程序，忽略 PATH 中的相对项，npm/npx 只用直接入口', () => {
  const directory = 'C:\\Program Files\\nodejs';
  const path = '.;tools;;' + directory;
  const program = directory + '\\node.exe';
  const args = ['包含 空格', 'a"b', '& whoami', '', '尾部\\'];
  const cli = directory + '\\node_modules\\npm\\bin\\npx-cli.js';
  const exists = (file: string) => [program, cli].includes(file);
  assert.deepEqual(windowsProgram('node', args, path, exists), { program, args });
  assert.deepEqual(windowsProgram('npx.cmd', args, path, exists), { program, args: [cli, ...args] });
  for (const cmd of ['.\\node.exe', 'C:node', '\\\\server\\app.exe', 'node:exe', 'node.cmd', 'npm']) {
    assert.equal(windowsProgram(cmd, args, path, exists), null);
  }
});

test('Windows 合并变量时大小写不能绕过 MCP 保留名或继承服务端凭据', () => {
  const env = sessionEnvironment({ Path: 'C:\\bin', SystemRoot: 'C:\\Windows', UserProfile: 'C:\\用户', OPENAI_API_KEY: 'private' }, 'win32');
  assert.equal(env.COMSPEC, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(env.PATH, 'C:\\bin');
  assert.equal(env.HOME, 'C:\\用户');
  assert.equal(env.OPENAI_API_KEY, undefined);
  for (const key of ['Path', 'node_options', 'uSeRpRoFiLe', 'SystemRoot', 'COMSPEC', 'HOME', 'TEMP', 'AppData']) {
    assert.equal(isMcpEnvironmentValue(key, 'x'), false);
  }
  assert.equal(isMcpEnvironmentValue('MCP_SERVER_TOKEN', 'private'), true);
});
