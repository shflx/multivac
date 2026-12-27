import type { DeletedProject, Project, Workspace } from '@multivac/contracts';

/**
 * 已删除项目在应用内的唯一一份：项目页据此恢复，归档、任务与 Inbox 等据此显示原名。
 * 删除与恢复先写入本地再重读；只采用最近一次发起的读取，较早发出的旧结果不会覆盖新结果。
 */
export class DeletedProjects {
  private projects: readonly DeletedProject[] | null = null;
  private loading: Promise<void> | null = null;
  private latestRead = 0;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly list: () => Promise<readonly DeletedProject[]>) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  snapshot = (): readonly DeletedProject[] | null => this.projects;

  /** 读取中时共用同一个请求，失败后再次调用会重新读取。 */
  ensureLoaded = (): Promise<void> => this.projects ? Promise.resolve() : this.loading ?? this.read();

  /** 事件流重连后重读；尚未读取过时什么也不做。 */
  refresh = async (): Promise<void> => {
    if (this.projects || this.loading) await this.read();
  };

  apply = (change: 'deleted' | 'restored', project: Project): void => {
    if (this.projects) {
      const others = this.projects.filter((item) => item.projectId !== project.projectId);
      // 删除时间以随后的重读为准，这里只让名称不出现空档。
      this.replace(change === 'deleted' ? [{ ...project, deletedAt: new Date().toISOString() }, ...others] : others);
    }
    this.read().catch(() => undefined);
  };

  private read(): Promise<void> {
    const read = ++this.latestRead;
    const loading = this.list().then((projects) => {
      if (read === this.latestRead) this.replace(projects);
    }).finally(() => {
      if (this.loading === loading) this.loading = null;
    });
    this.loading = loading;
    return loading;
  }

  private replace(projects: readonly DeletedProject[]): void {
    this.projects = projects;
    for (const listener of this.listeners) listener();
  }
}

/** 查名称用的工作区列表：现有工作区之后附上已删除项目；不能用于选择或切换。 */
export function withDeletedProjects(
  workspaces: readonly Workspace[] | null,
  deleted: readonly DeletedProject[] | null,
): readonly Workspace[] | null {
  if (!workspaces || !deleted?.length) return workspaces;
  const current = new Set(workspaces.map((workspace) => workspace.workspaceId));
  return [...workspaces, ...deleted.filter((project) => !current.has(project.projectId))
    .map((project) => ({ workspaceId: project.projectId, name: project.name, project }))];
}
