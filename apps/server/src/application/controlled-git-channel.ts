import type { ChildProcess } from 'node:child_process';
import { systemGit } from '../host/commands.js';
import { gitProcess, nullConfig } from '../host/git.js';
import { isolationInstalled, restrictedExit, stopRestricted } from '../host/restricted.js';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { TaskServiceError } from '../modules/tasks/task-error.js';

export interface GitBoundary { directory: string; gitDirectory: string; commonDirectory: string; branch?: string; identity?: string }
export interface GitCommitIdentity { name: string; email: string }
export type ControlledGit = (args: string[], allowMissing?: boolean, identity?: GitCommitIdentity) => Promise<string>;
type GitIdentityValues = { name?: string | undefined; email?: string | undefined };
export type ReadGlobalGitIdentity = () => Promise<GitIdentityValues>;
const gitIdentityQuery = ['--null', '--get-regexp', '^user\\.(name|email)$'];

function parseGitIdentity(output: string): GitIdentityValues {
  const identity: GitIdentityValues = {};
  for (const entry of output.split('\0')) {
    const [key, ...value] = entry.split('\n');
    if (key === 'user.name' || key === 'user.email') {
      identity[key === 'user.name' ? 'name' : 'email'] = value.join('\n').trim() || undefined;
    }
  }
  return identity;
}

export type BrowserGit = (args: string[], allowMissing?: boolean) => Promise<{ code: number; stdout: Buffer }>;
export class BrowserGitError extends Error {
  constructor(readonly reason: 'BUSY' | 'TIMEOUT' | 'LIMIT' | 'UNSUPPORTED_PLATFORM' | 'READ_FAILED') { super(reason); }
}
interface GitOperationOptions {
  boundary: () => Promise<GitBoundary>;
  lease: (phase: 'starting' | 'settled', marker: string, bytes: number) => number;
  inputBytes?: number;
  readOnly?: boolean;
}
const fail = (message: string): never => { throw new TaskServiceError('INVALID_REQUEST', message); };

export class GitCommitIdentityMissingError extends TaskServiceError {
  constructor(fields: string) {
    super('INVALID_REQUEST', `Git 提交身份缺少 ${fields}。请在项目仓库运行 git config --local user.name "姓名" 或 git config --local user.email "邮箱" 配置缺失项，也可将 --local 换成 --global 配置全局身份。`);
  }
}

/** 姓名和邮箱独立回退。提交入口必须在暂存前取得完整身份。 */
export async function resolveGitCommitIdentity(git: ControlledGit, readGlobalIdentity: ReadGlobalGitIdentity): Promise<GitCommitIdentity> {
  const worktreeEnabled = (await git(['config', '--local', '--includes', '--bool', '--get', 'extensions.worktreeConfig'], true)).trim() === 'true';
  const worktree = worktreeEnabled
    ? parseGitIdentity(await git(['config', '--worktree', '--includes', ...gitIdentityQuery], true)) : {};
  const project = worktree.name && worktree.email ? {}
    : parseGitIdentity(await git(['config', '--local', '--includes', ...gitIdentityQuery], true));
  const name = worktree.name ?? project.name;
  const email = worktree.email ?? project.email;
  const global = name && email ? {} : await readGlobalIdentity();
  const identity = { name: name ?? global.name, email: email ?? global.email };
  if (!identity.name || !identity.email) {
    const missing = [!identity.name && 'user.name', !identity.email && 'user.email'].filter(Boolean).join('、');
    throw new GitCommitIdentityMissingError(missing);
  }
  return { name: identity.name, email: identity.email };
}

/** 受控 Git 共用执行通道；只读操作不授予工作树、索引、对象库或引用的写权限。 */
export class ControlledGitChannel {
  private readonly busy = new Set<string>();
  private readonly children = new Map<ChildProcess, string>();
  private disposed = false;
  private readonly operations = new Set<Promise<void>>();
  get hasOperations(): boolean { return this.operations.size > 0; }
  constructor(private readonly protectedPaths: readonly string[] = [],
    private readonly globalConfigEnvironment: NodeJS.ProcessEnv = process.env) {}
  processesStopped(sessionId: string): boolean { return ![...this.children.values()].includes(sessionId); }
  async dispose(): Promise<void> {
    this.disposed = true;
    for (const child of this.children.keys()) stopRestricted(child);
    await Promise.all([...this.operations]);
  }

  private async gitExecutable(): Promise<string> {
    const path = systemGit();
    if (!path || !isolationInstalled()) return fail('本机缺少 Git 或受限执行组件，未执行。');
    return realpath(path);
  }

  async run<T>(sessionId: string, signal: AbortSignal, options: GitOperationOptions,
    action: (git: ControlledGit, boundary: GitBoundary, readGlobalIdentity: ReadGlobalGitIdentity) => Promise<T>): Promise<T> {
    return this.operate(sessionId, signal, options, action);
  }

  async browse<T>(sessionId: string, signal: AbortSignal, boundary: GitOperationOptions['boundary'], source: 'work' | 'history',
    action: (git: BrowserGit, boundary: GitBoundary, signal: AbortSignal) => Promise<T>): Promise<T> {
    const deadline = AbortSignal.timeout(12000);
    const combined = AbortSignal.any([signal, deadline]);
    try {
      return await this.operate(sessionId, combined, { boundary, readOnly: true, lease: () => 1024 * 1024, source },
        (_, checked, __, git) => action(git, checked, combined));
    } catch (error) {
      if (deadline.aborted) throw new BrowserGitError('TIMEOUT');
      throw error;
    }
  }

  private async operate<T>(sessionId: string, signal: AbortSignal, options: GitOperationOptions & { source?: 'work' | 'history' },
    action: (git: ControlledGit, boundary: GitBoundary, readIdentity: ReadGlobalGitIdentity, bytes: BrowserGit) => Promise<T>): Promise<T> {
    const browser = options.source !== undefined;
    let commands = 0;
    signal.throwIfAborted();
    if (this.disposed) fail('受控 Git 通道已停止。');
    let settled!: () => void;
    const completion = new Promise<void>(resolve => { settled = resolve; });
    this.operations.add(completion);
    const marker = randomUUID();
    let leased = false, unconfirmed = false, outputBytes = 0, directory: string | undefined;
    try {
      const allowance = Math.min(1024 * 1024, options.lease('starting', marker, options.inputBytes ?? 0)); leased = true;
      const boundary = await options.boundary();
      if (!options.readOnly && !boundary.branch) fail('Git 写入必须绑定任务分支。');
      if (this.busy.has(boundary.directory)) {
        if (browser) throw new BrowserGitError('BUSY');
        fail('当前目录正在执行 Git 操作，请等待结束后再试。');
      }
      directory = boundary.directory; this.busy.add(directory);
      const executable = await this.gitExecutable().catch(error => {
        if (browser) throw new BrowserGitError('UNSUPPORTED_PLATFORM');
        throw error;
      });
      const quote = (path: string) => JSON.stringify(path);
      const protectedRoots: string[] = [];
      for (const path of this.protectedPaths) {
        protectedRoots.push(resolve(path));
        try { protectedRoots.push(await realpath(path)); } catch { /* 缺失目录也按声明路径拒绝。 */ }
      }
      const runtimeReads = ['/usr', '/bin', '/System', '/Library/Apple/System', dirname(executable), join(dirname(dirname(executable)), 'lib')];
      const history = options.source === 'history';
      const reads = [...runtimeReads, ...(history ? [] : [boundary.directory]), boundary.commonDirectory];
      const protectedDenials = protectedRoots.map(path => `(deny file-read* file-write* (subpath ${quote(path)}))`).join(' ');
      const profile = `(version 1) (deny default) (allow process-exec) (deny process-fork)
        (allow file-read-metadata (vnode-type DIRECTORY))
        (allow file-read* (literal "/") ${reads.map(path => `(subpath ${quote(path)})`).join(' ')} (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom"))
        ${options.readOnly ? '(allow file-write* (literal "/dev/null"))' : `(allow file-write* (subpath ${quote(boundary.directory)}) (subpath ${quote(boundary.gitDirectory)})
          (subpath ${quote(join(boundary.commonDirectory, 'objects'))})
          (literal ${quote(join(boundary.commonDirectory, boundary.branch!))}) (literal ${quote(join(boundary.commonDirectory, `${boundary.branch}.lock`))})
          (literal ${quote(join(boundary.commonDirectory, 'logs', boundary.branch!))}) (literal ${quote(join(boundary.commonDirectory, 'logs', `${boundary.branch}.lock`))})
          (literal "/dev/null"))`}
        ${protectedDenials}`;
      const fixed = ['--no-optional-locks', '--no-replace-objects', '--literal-pathspecs', `--git-dir=${boundary.gitDirectory}`, ...(history ? [] : [`--work-tree=${boundary.directory}`]),
        '-c', `core.hooksPath=${nullConfig}`, '-c', 'core.fsmonitor=false', '-c', `core.attributesFile=${nullConfig}`, '-c', 'core.logAllRefUpdates=false',
        '-c', 'commit.gpgSign=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false'];
      if (browser) {
        fixed.unshift('--no-pager');
        for (const setting of ['protocol.allow=never', 'color.ui=false', 'core.untrackedCache=false', 'submodule.recurse=false',
          'log.showSignature=false', 'diff.autoRefreshIndex=false', 'diff.suppressBlankEmpty=false']) fixed.push('-c', setting);
      }
      const execute = async (args: string[], allowMissing: boolean, sandbox: string, cwd: string, identity?: GitCommitIdentity, operation?: 'add' | 'commit') => {
        if (browser && ++commands > 32) throw new BrowserGitError('LIMIT');
        signal.throwIfAborted();
        if (this.disposed) fail('受控 Git 通道已停止。');
        const checked = await options.boundary();
        if (checked.gitDirectory !== boundary.gitDirectory || checked.directory !== boundary.directory || checked.commonDirectory !== boundary.commonDirectory || checked.identity !== boundary.identity || checked.branch !== boundary.branch) fail('Git 读取或执行边界已失效。');
        signal.throwIfAborted();
        // 边界读取会让出执行权；关闭后不能在这段等待结束时再启动新进程。
        if (this.disposed) fail('受控 Git 通道已停止。');
        let timedOut = false;
        const result = await new Promise<{ code: number | null; stdout: Buffer; stderr: string }>((resolveResult, reject) => {
          const child = gitProcess({ program: executable, args, cwd, macProfile: sandbox, repo: boundary,
            history, protectedPaths: protectedRoots, identity, operation });
          this.children.set(child, sessionId);
          const stdout: Buffer[] = [], stderr: Buffer[] = [];
          let executionError: Error | undefined;
          const stop = () => { stopRestricted(child); };
          const timer = setTimeout(() => { timedOut = true; stop(); }, browser ? 5000 : 30000);
          signal.addEventListener('abort', stop, { once: true });
          if (signal.aborted) stop();
          const receive = (chunks: Buffer[]) => (chunk: Buffer) => { outputBytes += chunk.length; if (outputBytes > allowance) stop(); else chunks.push(chunk); };
          child.stdout.on('data', receive(stdout)); child.stderr.on('data', receive(stderr));
          child.once('error', error => { executionError = error; });
          child.once('close', status => {
            clearTimeout(timer); signal.removeEventListener('abort', stop);
            const code = restrictedExit(child, status);
            if (code === undefined && child.pid !== undefined) {
              unconfirmed = true;
              reject(new Error('Git 进程停止未核实，保留执行租约。')); return;
            }
            this.children.delete(child);
            if (executionError) reject(executionError);
            else resolveResult({ code: code ?? null, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString('utf8') });
          });
        });
        signal.throwIfAborted();
        if (browser && timedOut) throw new BrowserGitError('TIMEOUT');
        if (browser && outputBytes > allowance) throw new BrowserGitError('LIMIT');
        if (outputBytes > allowance) fail('Git 操作输出超过当前额度，已停止。请缩小查看范围后重试。');
        if (result.code !== 0 && !(allowMissing && result.code === 1)) {
          if (browser) throw new BrowserGitError('READ_FAILED');
          return fail(`Git 操作未成功：${(result.stderr || result.stdout.toString('utf8')).trim().slice(0, 2000) || '执行已停止，请先检查当前状态。'}`);
        }
        return { code: result.code, stdout: result.stdout };
      };
      const cwd = history ? boundary.gitDirectory : boundary.directory;
      const bytes: BrowserGit = (args, allowMissing = false) => execute([...fixed, ...args], allowMissing, profile, cwd);
      const git: ControlledGit = async (args, allowMissing = false, identity) =>
        (await execute([...fixed, ...args], allowMissing, profile, cwd, identity,
          !options.readOnly && (args[0] === 'add' || args[0] === 'commit') ? args[0] : undefined)).stdout.toString('utf8');
      const readGlobalIdentity: ReadGlobalGitIdentity = async () => {
        const home = this.globalConfigEnvironment.HOME || homedir();
        const xdg = this.globalConfigEnvironment.XDG_CONFIG_HOME;
        const readIdentity = async (file: string) => {
          const config = await realpath(file).catch(error => {
            if (error.code === 'ENOENT') return undefined;
            throw error;
          });
          if (!config) return {};
          // 全局配置只在独立的只读查询中可见。暂存和提交进程仅接收解析后的身份。
          const sandbox = `(version 1) (deny default) (allow process-exec) (deny process-fork)
            (allow file-read-metadata (vnode-type DIRECTORY))
            (allow file-read* (literal "/") (literal "/dev/null") (literal ${quote(config)})
              ${runtimeReads.map(path => `(subpath ${quote(path)})`).join(' ')})
            (allow file-write* (literal "/dev/null")) ${protectedDenials}`;
          return parseGitIdentity((await execute(['config', '--file', config, '--no-includes', ...gitIdentityQuery], true, sandbox, '/')).stdout.toString('utf8'));
        };
        const user = await readIdentity(join(home, '.gitconfig'));
        if (user.name && user.email) return user;
        const xdgUser = await readIdentity(join(xdg && isAbsolute(xdg) ? xdg : join(home, '.config'), 'git', 'config'));
        return { name: user.name ?? xdgUser.name, email: user.email ?? xdgUser.email };
      };
      if (process.platform !== 'darwin') {
        // 命名空间内看不见的 include 会被 Git 当作可选文件忽略，显式拒绝，避免误报完整配置。
        const include = await git(['config', '--no-includes', '--name-only', '--get-regexp', '^include(if\\..*)?\\.path$'], true);
        if (include.trim()) fail('受控 Git 不允许仓库引用额外配置文件。');
      }
      // 禁用仓库声明的 clean/process 过滤器，避免暂存时启动任意外部程序。
      const filters = await git(['config', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|process|required)$'], true);
      for (const key of filters.trim().split('\n').filter(Boolean)) {
        if (!/^filter\.[^=\r\n]+\.(clean|process|required)$/u.test(key)) fail('仓库过滤器配置无效。');
        fixed.push('-c', `${key}=${key.endsWith('.required') ? 'false' : ''}`);
      }
      return await action(git, boundary, readGlobalIdentity, bytes);
    } finally {
      try { if (leased && !unconfirmed) options.lease('settled', marker, outputBytes); }
      finally { if (directory && !unconfirmed) this.busy.delete(directory); this.operations.delete(completion); settled(); }
    }
  }
}
