import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { systemEnvironment } from './commands.js';
import { spawnRestricted } from './restricted.js';

interface Repository {
  directory: string;
  gitDirectory: string;
  commonDirectory: string;
  branch?: string;
}

export const nullConfig = process.platform === 'win32' ? 'NUL' : '/dev/null';

export function gitEnvironment(home: string): NodeJS.ProcessEnv {
  return { ...systemEnvironment(), HOME: home, TMPDIR: home, LC_ALL: 'C', LANG: 'C.UTF-8',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nullConfig, GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat', PAGER: 'cat', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' };
}

// Git 通过同目录锁文件替换索引和引用。只在实际写命令中挂入必要目录，已有的
// 其他分支、配置、钩子和对象包继续只读。普通检查不授予任何写权限。
function gitMounts(repo: Repository, history: boolean, operation?: 'add' | 'commit') {
  const { directory, gitDirectory, commonDirectory, branch } = repo;
  const read = history ? [commonDirectory] : [directory, commonDirectory];
  const write: string[] = [];
  if (!operation) return { read, write };
  if (!branch || !/^refs\/heads\/[^\\\0]+$/u.test(branch) || branch.split('/').some(part => !part || part.startsWith('.'))) {
    throw new Error('不能确认本次提交的目标分支。');
  }
  const objects = join(commonDirectory, 'objects');
  write.push(gitDirectory, objects);
  if (process.platform === 'linux') {
    for (const name of ['HEAD', 'commondir', 'gitdir', 'config.worktree', 'config', 'hooks', 'info',
      'packed-refs', 'worktrees', 'refs', 'logs/refs', 'objects/pack', 'objects/info']) {
      const path = join(gitDirectory, name);
      if (existsSync(path)) read.push(path);
    }
    if (operation === 'commit') {
      for (const path of [join(commonDirectory, branch), join(commonDirectory, 'logs', branch)]) {
        const parent = dirname(path);
        if (!existsSync(parent)) continue;
        write.push(parent);
        for (const name of readdirSync(parent)) if (name !== basename(path)) read.push(join(parent, name));
      }
    }
  }
  return { read, write };
}

export function gitProcess(options: {
  program: string; args: string[]; cwd: string; macProfile: string; repo: Repository;
  history: boolean; protectedPaths: string[]; identity?: { name: string; email: string } | undefined;
  operation?: 'add' | 'commit' | undefined;
}) {
  const { program, args, cwd, macProfile, repo, history, protectedPaths, identity, operation } = options;
  const config = args[0] === 'config' && args[1] === '--file' ? args[2] : undefined;
  const mounts = config ? { read: [config], write: [] } : gitMounts(repo, history, operation);
  const env = gitEnvironment(repo.directory);
  if (identity) Object.assign(env, { GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email });
  return spawnRestricted({ program, args, cwd, env, macProfile, ...mounts, protectedPaths,
    repository: config ? undefined : { gitDirectory: repo.gitDirectory, commonDirectory: repo.commonDirectory,
      ...(operation && repo.branch ? { branch: repo.branch } : {}) } });
}
