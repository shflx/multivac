import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { systemGit } from '../host/commands.js';
import { gitEnvironment, nullConfig } from '../host/git.js';
import { checkLocalPath } from '../host/paths.js';
import { workingGitBoundary } from './git-read-service.js';

const runFile = promisify(execFile);
const absent = (error: unknown) => {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  return null;
};

/** 只认可项目根的 Git 入口。坏指针、没有 Git、没有提交和非 Git 目录是不同情况。 */
export async function planWorktree(source: string, protectedPaths: readonly string[], signal: AbortSignal) {
  for (let path = source; ; path = dirname(path)) {
    const entry = join(path, '.git');
    const marker = await lstat(entry).catch(absent);
    // 当前项目声明的入口必须完整。上级只有空的 .git 占位目录时不构成仓库。
    if (marker && (source === path || !marker.isDirectory() || await lstat(join(entry, 'HEAD')).catch(absent))) {
      if (source !== path) throw new Error('Git 项目的主目录须为仓库根目录，不能隐式扩大到上级目录。');
      break;
    }
    if (dirname(path) === path) return null;
  }
  const program = systemGit();
  if (!program) throw new Error('项目使用 Git，请安装 Git 后再启动任务。');
  const boundary = await workingGitBoundary(source, protectedPaths);
  const { commonDirectory, gitDirectory } = boundary;
  const env = gitEnvironment(source);
  const fixed = ['-c', `core.hooksPath=${nullConfig}`, '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false',
    '-c', 'protocol.allow=never', '-c', 'checkout.workers=1', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0'];
  const git = async (args: string[], missing = false) => {
    signal.throwIfAborted();
    try {
      // 创建期间等待 Git 返回后再响应取消。中途终止父进程可能遗留子进程与半成品。
      const result = await runFile(program, [...fixed, ...args], { cwd: source, env, windowsHide: true,
        maxBuffer: 1024 * 1024, timeout: 60000 });
      return result.stdout.trim();
    } catch (error) {
      if (missing && (error as {code?: number}).code === 1) return '';
      throw new Error('任务仓库命令失败，请核对 Git 版本、仓库配置、分支和目录权限。');
    }
  };
  for (const path of [join(commonDirectory, 'config'), join(gitDirectory, 'config.worktree')]) {
    const info = await lstat(path).catch(absent);
    if (!info) continue;
    checkLocalPath(path);
    if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024 || await realpath(path) !== resolve(path)) throw new Error('项目 Git 配置不安全。');
    const include = await git(['config', '--file', path, '--no-includes', '--name-only', '--get-regexp', '^include(if\\..*)?\\.path$'], true);
    if (include) throw new Error('准备任务目录时不允许仓库引用额外配置文件。');
  }
  const top = await git(['rev-parse', '--show-toplevel']);
  if (await realpath(top) !== source || await realpath(await git(['rev-parse', '--absolute-git-dir'])) !== gitDirectory) {
    throw new Error('Git 仓库根与已核对的项目目录不一致。');
  }
  const baseline = await git(['rev-parse', '--verify', 'HEAD^{commit}']);
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(baseline)) throw new Error('无法确定任务基线提交。');
  const filters = await git(['config', '--name-only', '--get-regexp', '^filter\\..*\\.(smudge|clean|process|required)$'], true);
  for (const key of filters.split('\n').filter(Boolean)) {
    if (!/^filter\.[^=\r\n]+\.(smudge|clean|process|required)$/u.test(key)) throw new Error('仓库过滤器配置无效。');
    fixed.push('-c', `${key}=${key.endsWith('.required') ? 'false' : ''}`);
  }
  return {
    baseline,
    async create(target: string, branch: string) {
      const current = await workingGitBoundary(source, protectedPaths);
      if (current.commonDirectory !== commonDirectory || current.gitDirectory !== gitDirectory) throw new Error('项目仓库边界已改变。');
      await git(['worktree', 'add', '-b', branch, target, baseline]);
      const created = await workingGitBoundary(target, protectedPaths);
      if (created.commonDirectory !== commonDirectory) throw new Error('任务 worktree 归属不符。');
    },
  };
}
