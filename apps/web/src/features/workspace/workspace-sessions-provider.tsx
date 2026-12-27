import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { DeletedProject, Workspace, WorkspaceSession } from '@multivac/contracts';
import {
  archiveWorkspaceSession,
  listWorkspaces,
  listWorkspaceSessions,
  moveSessionToProject,
  renameWorkspaceSession,
  restoreWorkspaceSession,
  setSessionToolReview,
} from '../../data/workspace-api.js';
import { listDeletedProjects } from '../../data/project-lifecycle-api.js';
import { DeletedProjects, withDeletedProjects } from './deleted-projects.js';
import { WorkspaceSessions } from './workspace-sessions.js';
import { Workspaces } from './workspaces.js';

interface WorkspaceStores { sessions: WorkspaceSessions; workspaces: Workspaces; deletedProjects: DeletedProjects }

const WorkspaceSessionsContext = createContext<WorkspaceStores | null>(null);

/** 应用级的工作区与工作会话列表：工作区与设置 · 归档页共用同一份。 */
export function WorkspaceSessionsProvider({ children }: { children: ReactNode }) {
  const [stores] = useState(() => ({
    sessions: new WorkspaceSessions({
      // 全部工作区的会话（含已归档）；各工作区按会话的 workspaceId 取自己的会话。
      list: async () => (await listWorkspaceSessions({ includeArchived: true, allWorkspaces: true })).sessions,
      rename: renameWorkspaceSession,
      archive: archiveWorkspaceSession,
      restore: restoreWorkspaceSession,
      moveToProject: moveSessionToProject,
      setToolReview: setSessionToolReview,
    }),
    workspaces: new Workspaces(listWorkspaces),
    deletedProjects: new DeletedProjects(listDeletedProjects),
  }));
  return <WorkspaceSessionsContext.Provider value={stores}>{children}</WorkspaceSessionsContext.Provider>;
}

/** 共享的会话与工作区列表本身（工作台变更同步据此写回别处的变化）。 */
export function useWorkspaceStores(): WorkspaceStores {
  const stores = useContext(WorkspaceSessionsContext);
  if (!stores) throw new Error('工作区列表必须在 WorkspaceSessionsProvider 内使用。');
  return stores;
}

export interface WorkspaceSessionsHandle
  extends Pick<WorkspaceSessions, 'ensureLoaded' | 'upsert' | 'rename' | 'archive' | 'restore' | 'moveToProject' | 'setToolReview'> {
  /** 全部工作区的工作会话（含已归档），按创建时间升序；尚未读取成功时为 null。 */
  sessions: readonly WorkspaceSession[] | null;
}

/** 订阅共享的工作会话列表；改名、归档、恢复与归入项目经这里完成，结果同时出现在各处。 */
export function useWorkspaceSessions(): WorkspaceSessionsHandle {
  const store = useWorkspaceStores().sessions;
  const sessions = useSyncExternalStore(store.subscribe, store.snapshot);
  const { ensureLoaded, upsert, rename, archive, restore, moveToProject, setToolReview } = store;
  return { sessions, ensureLoaded, upsert, rename, archive, restore, moveToProject, setToolReview };
}

export interface WorkspacesHandle extends Pick<Workspaces, 'ensureLoaded' | 'upsert'> {
  /** 全部工作区：项目工作区在前，默认工作区在最后；尚未读取成功时为 null。 */
  workspaces: readonly Workspace[] | null;
}

const NOOP_SUBSCRIBE = () => () => undefined;
const EMPTY_SNAPSHOT = () => null;
const NOOP_ENSURE_WORKSPACES = async (): Promise<readonly Workspace[]> => [];

/** 订阅共享的工作区列表（含项目与目录）。 */
export function useWorkspaces(): WorkspacesHandle {
  const store = useWorkspaceStores().workspaces;
  const workspaces = useSyncExternalStore(store.subscribe, store.snapshot);
  const { ensureLoaded, upsert } = store;
  return { workspaces, ensureLoaded, upsert };
}

/** 可选订阅工作区列表：远程入口不挂载 WorkspaceSessionsProvider 时返回空只读占位。 */
export function useOptionalWorkspaces(): Pick<WorkspacesHandle, 'workspaces' | 'ensureLoaded'> {
  const store = useContext(WorkspaceSessionsContext)?.workspaces ?? null;
  const workspaces = useSyncExternalStore(store?.subscribe ?? NOOP_SUBSCRIBE, store?.snapshot ?? EMPTY_SNAPSHOT);
  return { workspaces, ensureLoaded: store?.ensureLoaded ?? NOOP_ENSURE_WORKSPACES };
}

/** 已删除的项目；首次使用时读取，读不到时为 null，名称照旧按现有工作区显示。远程入口没有这份列表。 */
export function useDeletedProjects(): readonly DeletedProject[] | null {
  const store = useContext(WorkspaceSessionsContext)?.deletedProjects ?? null;
  useEffect(() => { store?.ensureLoaded().catch(() => undefined); }, [store]);
  return useSyncExternalStore(store?.subscribe ?? NOOP_SUBSCRIBE, store?.snapshot ?? EMPTY_SNAPSHOT);
}

/** 查名称用的工作区列表（含已删除项目），让历史内容仍显示原名；选择与切换用 `useWorkspaces`。 */
export function useNamedWorkspaces(): readonly Workspace[] | null {
  const { workspaces } = useOptionalWorkspaces();
  const deleted = useDeletedProjects();
  return useMemo(() => withDeletedProjects(workspaces, deleted), [workspaces, deleted]);
}
