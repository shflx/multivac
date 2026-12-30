import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { systemEnvironment, systemGit } from './commands.js';
import { gitEnvironment, nullConfig } from './git.js';
import { isolationInstalled, restrictedExit, spawnRestricted, stopRestricted, type RestrictedCommand } from './restricted.js';

type Probe = 'git' | 'git-write' | 'skill';
const pending = new Map<Probe, Promise<boolean>>();

function run(command: RestrictedCommand): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawnRestricted(command);
    const timer = setTimeout(() => stopRestricted(child), 10_000);
    let result = '';
    child.stdout.on('data', (chunk: Buffer) => {
      if (result.length < 4096) result += chunk.toString('utf8');
      else stopRestricted(child);
    });
    child.stderr.resume();
    child.once('error', () => { /* close 同时覆盖未启动和已退出。 */ });
    child.once('close', code => {
      clearTimeout(timer);
      if (restrictedExit(child, code) === 0) resolve(result.trim());
      else reject(new Error('隔离探测失败。'));
    });
  });
}

async function probe(kind: Probe): Promise<boolean> {
  const program = kind === 'skill' ? process.execPath : systemGit();
  if (!isolationInstalled() || !program) return false;
  const cwd = await mkdtemp(join(await realpath(tmpdir()), 'multivac-check-'));
  try {
    const config = join(cwd, 'config');
    const runtime = ['/usr', '/bin', '/System', '/Library/Apple/System', '/opt/homebrew/Cellar', '/opt/homebrew/lib',
      dirname(program), join(dirname(dirname(program)), 'lib'), cwd].map(path => `(subpath ${JSON.stringify(path)})`).join(' ');
    const macProfile = `(version 1) (deny default) (allow process-exec) (deny process-fork)
      (allow process-info* (target self)) (allow sysctl-read) (allow file-read-metadata (vnode-type DIRECTORY))
      (allow file-read* (literal "/") ${runtime} (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom"))
      (allow file-write* (literal "/dev/null") ${kind === 'git' ? '' : `(subpath ${JSON.stringify(cwd)})`})`;
    const base = { program, cwd, macProfile, protectedPaths: [], env: gitEnvironment(cwd) };
    if (kind === 'skill') {
      await run({ ...base, env: { ...systemEnvironment(), HOME: cwd, TMPDIR: cwd, OPENSSL_CONF: nullConfig },
        args: ['-e', `require('node:fs').writeFileSync('result','ready')`], read: [], write: [cwd] });
      return await readFile(join(cwd, 'result'), 'utf8') === 'ready';
    }
    if (kind === 'git') {
      await writeFile(config, '[multivac]\nprobe = ready\n', { mode: 0o600 });
      return await run({ ...base, args: ['config', '--file', config, '--no-includes', '--get', 'multivac.probe'],
        read: [config], write: [] }) === 'ready';
    }
    // 只在一次性空仓库写入合成对象，绝不在用户项目中 add、commit 或移动引用。
    const gitDirectory = join(cwd, '.git'), branch = 'refs/heads/probe';
    await mkdir(join(gitDirectory, 'refs', 'heads'), { recursive: true });
    await mkdir(join(gitDirectory, 'objects'));
    await writeFile(join(gitDirectory, 'HEAD'), `ref: ${branch}\n`);
    const object = await run({ ...base, cwd: gitDirectory, repository: { gitDirectory, commonDirectory: gitDirectory, branch },
      args: [`--git-dir=${gitDirectory}`, 'hash-object', '-w', '--stdin'], input: Buffer.from('probe'),
      read: [gitDirectory], write: [join(gitDirectory, 'objects')] });
    return /^[a-f0-9]{40}$/u.test(object) &&
      (await readFile(join(gitDirectory, 'objects', object.slice(0, 2), object.slice(2)))).length > 0;
  } finally { await rm(cwd, { recursive: true, force: true }); }
}

/** 只合并在途请求。安装组件或调整权限后，用户可以立即重新检测。 */
export function restrictedAvailable(kind: Probe): Promise<boolean> {
  if (!pending.has(kind)) pending.set(kind, probe(kind).catch(() => false).finally(() => pending.delete(kind)));
  return pending.get(kind)!;
}
