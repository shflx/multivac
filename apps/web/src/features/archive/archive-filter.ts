import type { DeletedProject, Workspace, WorkspaceSession } from '@multivac/contracts';

export const ALL_WORKSPACES = 'all';
export interface ArchiveFilter { workspaceId: string; query: string }
export const DEFAULT_ARCHIVE_FILTER: ArchiveFilter = { workspaceId: ALL_WORKSPACES, query: '' };

/** 只展示工作会话，按实际归档时间倒序；不受创建顺序和栈式层级影响。 */
export function filterArchives(sessions: readonly WorkspaceSession[], filter: ArchiveFilter): WorkspaceSession[] {
  const query = filter.query.trim().toLocaleLowerCase();
  return sessions.filter((session) => session.kind === 'work' && session.archivedAt !== null
    && (filter.workspaceId === ALL_WORKSPACES || session.workspaceId === filter.workspaceId)
    && (!query || session.title.toLocaleLowerCase().includes(query)))
    .sort((a, b) => Date.parse(b.archivedAt!) - Date.parse(a.archivedAt!));
}

/** 使用真实工作区 id；“最近”等逻辑集合没有唯一归属，打开全部归档。 */
export function archiveWorkspaceFilter(workspaces: readonly Workspace[], workspaceId: string): string {
  return workspaces.some((workspace) => workspace.workspaceId === workspaceId) ? workspaceId : ALL_WORKSPACES;
}

/** 现有工作区，加上仍有归档会话的已删除项目（注明已删除，与同名的现有项目区分）。 */
export function projectFilterOptions(
  workspaces: readonly Workspace[], deleted: readonly DeletedProject[] = [], sessions: readonly WorkspaceSession[] = [],
): Array<{ value: string; label: string }> | null {
  const archived = deleted.filter((project) => sessions.some((session) =>
    session.kind === 'work' && session.archivedAt !== null && session.workspaceId === project.projectId));
  if (!workspaces.some((workspace) => workspace.project) && archived.length === 0) return null;
  return [{ value: ALL_WORKSPACES, label: '全部项目' }, ...workspaces.map((workspace) => ({
    value: workspace.workspaceId, label: workspace.name,
  })), ...archived.map((project) => ({ value: project.projectId, label: `${project.name}（已删除）` }))];
}
