import { DEFAULT_WORKSPACE_ID, GLOBAL_ASSISTANT_SESSION_ID, type DeviceSessions, type Workspace } from '@multivac/contracts';
import type { SessionRecord } from '../../modules/sessions/session-registry.js';
import type { SqliteAssistantStore } from '../../storage/sqlite-assistant-store.js';

export type SessionScope = { kind: 'global' } | { kind: 'work' } | { kind: 'run'; taskId: string; runId: string };
export interface DeviceScope {
  current(): boolean;
  session(id: string): SessionScope | null;
}

export interface DeviceSessionPolicy {
  session(id: string): SessionScope | null;
  list(): DeviceSessions;
  canSendMessageFiles(id: string): boolean;
}

/** 只查持久归属和已有运行时的状态；不能为判权初始化会话。 */
export function createDeviceSessionPolicy(
  store: Pick<SqliteAssistantStore, 'sessions' | 'workspaces' | 'schedules' | 'subagents' | 'taskRuns' | 'tasks'>,
  unavailable: (id: string) => boolean,
  hasRuntime: (id: string) => boolean,
): DeviceSessionPolicy {
  function classify(record: SessionRecord, workspace: Workspace | undefined): SessionScope | null {
    const { sessionId, workspaceId, workingDirectory } = record;
    if (record.kind !== 'work' || record.host || record.archivedAt !== null || !workingDirectory ||
      !record.runtimeSessionRef || unavailable(sessionId) || store.sessions.archivedByProject(sessionId) ||
      store.schedules.bySession(sessionId) !== null || store.subagents.bySession(sessionId) !== null) return null;
    if (!workspace || workspace.workspaceId !== workspaceId || (!workspace.project && workspaceId !== DEFAULT_WORKSPACE_ID)) return null;

    // 即使任务已删除，残留运行也不能降级为普通工作会话。
    const run = store.taskRuns.bySession(sessionId);
    if (run !== null) {
      const task = store.tasks.get(run.taskId);
      if (run.sessionId !== sessionId || !run.runId || !task || task.taskId !== run.taskId || task.deletedAt !== undefined) return null;
      return { kind: 'run', taskId: run.taskId, runId: run.runId };
    }
    return ['session-temp', 'project-managed', 'project-mounted'].includes(workingDirectory.kind) ? { kind: 'work' } : null;
  }

  function session(id: string): SessionScope | null {
    if (id === GLOBAL_ASSISTANT_SESSION_ID) return { kind: 'global' };
    try {
      const record = store.sessions.get(id);
      return record?.sessionId === id ? classify(record, store.workspaces.get(record.workspaceId)) : null;
    } catch { return null; }
  }

  function list(): DeviceSessions {
    const sessions: DeviceSessions['sessions'] = [];
    const workspaces = new Map(store.workspaces.list().map(item => [item.workspaceId, item]));
    for (const record of store.sessions.list(null, 'work')) {
      const { sessionId, title, workspaceId, createdAt, lastActivityAt, navigationRun } = record;
      const workspace = workspaces.get(workspaceId);
      if (!workspace || classify(record, workspace)?.kind !== 'work') continue;
      sessions.push({ sessionId, title, workspaceId, createdAt, lastActivityAt: lastActivityAt ?? createdAt, projectTitle: workspace.project?.name ?? null,
        ...(navigationRun && (!navigationRun.processing || hasRuntime(sessionId))
          ? { navigationRun: { processing: navigationRun.processing, cursor: navigationRun.cursor } } : {}) });
    }
    return { sessions };
  }
  return { session, list, canSendMessageFiles(id) {
    const kind = session(id)?.kind;
    return kind === 'global' || kind === 'work';
  } };
}
