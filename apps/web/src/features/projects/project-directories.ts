import { PROJECT_FILE_SCOPE_NOTE, PROJECT_CWD_CHANGE_NOTE } from '@multivac/contracts';
import type { CreateProject, Project, ProjectDirectoryKind, Workspace } from '@multivac/contracts';

/**
 * 项目目录的两种来源及其规则说明（文案按原型）：托管目录由 Multivac 创建并维护，挂载目录是用户已有的目录。
 * 两者在目录内的修改都自动执行。
 */
export const PROJECT_DIRECTORY_KINDS: Record<ProjectDirectoryKind, { label: string; rule: string }> = {
  managed: { label: '项目托管目录', rule: '由 Multivac 创建并托管，普通项目工作会话可直接读取、编辑和写入。' },
  mounted: { label: '挂载目录', rule: '你已有的目录，普通项目工作会话可直接读取、编辑和写入；项目范围外无其他授权的访问仍需确认。' },
};

/** 访问范围随当前记录生效，默认 cwd 的变更只作用于新会话。 */
export const DIRECTORY_CHANGE_NOTE = `${PROJECT_FILE_SCOPE_NOTE}${PROJECT_CWD_CHANGE_NOTE}`;

/** 工作区列表中的全部项目，按创建顺序。 */
export function projectsOf(workspaces: readonly Workspace[] | null): Project[] {
  return (workspaces ?? []).flatMap((workspace) => workspace.project ? [workspace.project] : []);
}

/** 新建项目的请求：名称与目录去掉首尾空白，目录为空表示创建托管目录。 */
export function createProjectInput(name: string, directory: string): CreateProject {
  const path = directory.trim();
  return { name: name.trim(), ...(path ? { directory: path } : {}) };
}

/**
 * 目录调整后要提交的全部路径（按顺序，第一个为主目录），交给更新接口整体替换：
 * - mount：新目录排在最后，不改变主目录；
 * - unmount：去掉该目录，卸载主目录时由下一个目录接替；
 * - primary：把该目录移到最前，其余顺序不变。
 */
export function directoryPaths(
  project: Project,
  change: { mount: string } | { unmount: string } | { primary: string },
): string[] {
  const paths = project.directories.map((directory) => directory.path);
  if ('mount' in change) return [...paths, change.mount.trim()];
  if ('unmount' in change) return paths.filter((path) => path !== change.unmount);
  return [change.primary, ...paths.filter((path) => path !== change.primary)];
}

/** 路径来自服务端，不能用当前浏览器的操作系统推断分隔符。 */
const driveRoot = /^[a-z]:[\\/]/iu;

export function displayPath(path: string): string {
  if (driveRoot.test(path)) return path.replace(/^[a-z]:[\\/]Users[\\/][^\\/]+(?=[\\/]|$)/iu, '~');
  return path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/u, '~');
}

/** 只在带盘符的路径上把反斜杠当作分隔符。根目录保留完整写法。 */
export function directoryName(path: string): string {
  const windows = driveRoot.test(path);
  const parts = (windows ? path.slice(3).split(/[\\/]/u) : path.split('/')).filter(Boolean);
  return parts.at(-1) ?? path;
}

/** 文件列表的相对路径统一用 /，提示中跟随服务端根目录的本机写法。 */
export function filePathLabel(root: string, relative: string): string {
  if (!relative) return root;
  if (driveRoot.test(root)) return `${root.replaceAll('/', '\\').replace(/\\+$/u, '')}\\${relative.replaceAll('/', '\\')}`;
  return `${root.replace(/\/+$/u, '')}/${relative}`;
}

/** 仅用于界面提示与去重。真实目录身份和授权始终由服务端核对。 */
export function sameDirectory(left: string, right: string): boolean {
  const key = (path: string) => {
    const value = path.trim();
    if (driveRoot.test(value)) return value.replaceAll('\\', '/').replace(/\/+$/u, '').toLowerCase() + '/';
    return value.replace(/\/+$/u, '') || '/';
  };
  return key(left) === key(right);
}

/**
 * 挂载前在输入框下就地说明的问题（文案按原型）：空路径，或与项目中已有目录的字面路径相同。
 * 其余规则（绝对路径、存在、范围、跟随符号链接后重复等）仍由确认卡上的服务端校验说明。
 */
export function mountPathError(project: Project, path: string): string {
  if (!path.trim()) return '请输入要挂载的目录。';
  if (project.directories.some((directory) => sameDirectory(directory.path, path))) return '这个目录已经在项目里了。';
  return '';
}
