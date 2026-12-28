import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import {
  DeleteProjectResponseSchema, RestoreProjectResponseSchema, RECENT_WORKSPACE_ID, terminalIsActive,
  type DeleteProject, type DeleteProjectResponse, type Project, type ProjectDeletionBlocker,
  type ProjectDeletionPreview, type RestoreProject, type RestoreProjectResponse, type Task,
  type WorkbenchChangeOrigin,
} from '@multivac/contracts';
import { checkSchema } from '../modules/validation.js';
import type { ProjectLifecycleFacts, SqliteAssistantStore } from '../storage/sqlite-assistant-store.js';
import type { WorkspaceSessionService } from './workspace-session-service.js';
import type { WorkbenchEventPublisher } from './workbench-events.js';
import { ProjectServiceError } from './project-service.js';

/** 与界面一致的任务状态名，用于说明任务为何阻止删除。 */
const TASK_STATUS_LABELS: Record<Task['status'], string> = {
  idle: '未开始', queued: '排队中', running: '执行中', waiting: '阻塞', review: '审核中', paused: '已暂停',
  done: '已完成', cancelled: '已取消', failed: '执行失败', recovery: '恢复待确认',
};

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export class ProjectDeletionConflict extends Error {
  constructor(message: string, readonly preview?: ProjectDeletionPreview) { super(message); }
}

interface Options {
  store: SqliteAssistantStore;
  sessions: WorkspaceSessionService;
  events: WorkbenchEventPublisher;
  resourcesDirectory(id: string): string;
  unavailableDirectories(project: Project): Project['directories'];
  occupied(id: string): boolean;
  release(id: string): void;
  publishTasks(tasks: Task[], origin: WorkbenchChangeOrigin): void;
}

export class ProjectLifecycle {
  constructor(private readonly options: Options) {}

  deleted() { return { projects: this.options.store.projects.deleted() }; }

  preview(projectId: string): ProjectDeletionPreview {
    return this.plan(this.options.store, projectId, this.resources(projectId)).preview;
  }

  private resources(projectId: string) {
    const path = this.options.resourcesDirectory(projectId);
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() ? path : null;
  }

  private plan(facts: ProjectLifecycleFacts, projectId: string, resources: string | null) {
    const project = facts.projects.get(projectId);
    if (!project) throw new ProjectServiceError('NOT_FOUND', '项目不存在或已删除。');
    const blockers: ProjectDeletionBlocker[] = [];
    const records = facts.sessions.list(projectId, 'work', { includeArchived: true });
    const sessions = records.filter(item => !item.archivedAt);
    const sessionIds = new Set(records.map(item => item.sessionId));
    const pending = new Set(facts.toolAuthorizations.listPending().map(request => request.sessionId));
    for (const { sessionId: id, title } of records) {
      if (this.options.occupied(id) || pending.has(id) || facts.commands.listNonTerminal(id).some(c => c.kind === 'send')) {
        blockers.push({ kind: 'session', id, title, reason: '回复、排队、授权或工具尚未结束。' });
      }
    }

    const allTasks = facts.tasks.forProject(projectId);
    const taskIds = new Set(allTasks.map(task => task.taskId));
    const unconfirmed = new Set(facts.taskRuns.unconfirmed(projectId).map(run => run.taskId));
    const pendingTasks = new Set(facts.humanRequests.listPending().map(request => request.taskId));
    const tasks: Task[] = [];
    for (const task of allTasks) {
      const id = task.taskId;
      const reason = unconfirmed.has(id) ? '执行停止尚未核实。'
        : pendingTasks.has(id) ? '有待处理的人工请求。'
        : !['idle', 'paused', 'failed', 'done', 'cancelled'].includes(task.status) ? `任务状态为“${TASK_STATUS_LABELS[task.status]}”。` : null;
      if (reason) blockers.push({ kind: 'task', id, title: task.title, reason });
      else if (!task.deletedAt && task.status !== 'done' && task.status !== 'cancelled') tasks.push(task);
    }
    for (const id of unconfirmed) {
      if (!taskIds.has(id)) blockers.push({ kind: 'task', id, title: facts.tasks.get(id)?.title ?? id, reason: '原项目执行停止尚未核实。' });
    }
    for (const terminal of facts.terminals.list(projectId, true)) {
      if (terminalIsActive(terminal.status)) blockers.push({ kind: 'terminal', id: terminal.terminalId, title: terminal.title, reason: '终端尚未确认结束。' });
    }
    for (const { run } of facts.subagents.unsettled()) {
      if (run.targetProject?.projectId === projectId || sessionIds.has(run.rootSessionId ?? run.parentSessionId) || run.taskId && taskIds.has(run.taskId)) {
        sessionIds.add(run.sessionId);
        blockers.push({ kind: 'subagent', id: run.id, title: run.title || run.goal, reason: '委派执行尚未确认结束。' });
      }
    }
    for (const { public: item } of facts.managedProcesses.active()) {
      if (sessionIds.has(item.sessionId) || item.taskId && taskIds.has(item.taskId)) {
        blockers.push({ kind: 'process', id: item.processId, title: item.name || item.processId, reason: '托管进程尚未确认退出。' });
      }
    }
    for (const item of facts.schedules.unsettled()) {
      const { action, name } = item.snapshot;
      if (action.kind === 'agent' && action.projectId === projectId) {
        blockers.push({ kind: 'occurrence', id: item.occurrenceId, title: name, reason: '定时触发尚未确认结束。' });
      }
    }
    const grants = facts.toolAuthorizations.listGrants().filter(item => item.scope === 'project' && item.projectId === projectId);
    const schedules = facts.schedules.activeForProject(projectId);
    const retainedDirectories: ProjectDeletionPreview['retainedDirectories'] = project.directories.flatMap(item =>
      item.kind === 'managed' ? [{ kind: 'managed' as const, path: item.path }] : []);
    if (resources) retainedDirectories.push({ kind: 'resources', path: resources });
    const preview: ProjectDeletionPreview = {
      projectId, name: project.name, retainedDirectories, blockers,
      archiveSessions: sessions.length, cancelTasks: tasks.length, revokeGrants: grants.length, pauseSchedules: schedules.length,
      fingerprint: digest({ project, generation: facts.projects.generation(projectId), resources, blockers,
        sessions: sessions.map(s => [s.sessionId, s.createdAt, s.title, s.workingDirectory]),
        tasks: tasks.map(t => [t.taskId, t.revision, t.status]), grants: grants.map(g => g.grantId),
        schedules: schedules.map(s => [s.scheduleId, s.revision]) }),
    };
    return { preview, project, sessions, tasks, grants, schedules };
  }

  delete(projectId: string, input: DeleteProject, origin: WorkbenchChangeOrigin): DeleteProjectResponse {
    const { store, sessions, events } = this.options;
    const { commandId } = input;
    const key = digest(['delete', projectId, input.name, input.fingerprint]);
    const replay = store.projects.lifecycleCommand(commandId);
    if (replay) {
      if (replay.fingerprint !== key || !checkSchema(DeleteProjectResponseSchema, replay.result)) throw new ProjectServiceError('COMMAND_ID_CONFLICT', '命令已用于不同操作。');
      return replay.result;
    }
    // 目录只做同步探测，不在 SQLite 写锁内执行文件操作。核对、提交间不让出事件循环。
    const resources = this.resources(projectId);
    const at = new Date().toISOString();
    const committed = store.projectTransaction(facts => {
      const plan = this.plan(facts, projectId, resources);
      const { preview } = plan;
      if (input.fingerprint !== preview.fingerprint || input.name !== preview.name || preview.blockers.length) {
        throw new ProjectDeletionConflict(input.name !== preview.name ? '项目名称不匹配。' : '删除影响已变化或仍有阻塞，请重新核对。', preview);
      }
      for (const session of plan.sessions) facts.sessions.archiveForProject(session.sessionId, at, commandId);
      const scenes = [projectId, RECENT_WORKSPACE_ID].flatMap(id => {
        if (!facts.workspaceScenes.get(id)) return [];
        const scene = sessions.getScene(id);
        return [{ ...scene, revision: facts.workspaceScenes.save(id, scene.scene) }];
      });
      const cancelled = plan.tasks.map(task => {
        const { executionTaskId: _owner, executionProgress: _progress, ...rest } = task;
        const next: Task = { ...rest, status: 'cancelled', pauseSource: null, humanResumeIntent: null,
          reason: '项目已删除，任务取消。', nextStep: '查看保留的记录。', updatedAt: at, revision: task.revision + 1 };
        const id = `project-cancel:${digest([commandId, task.taskId])}`;
        facts.tasks.save(next, task.revision);
        facts.tasks.saveCommand({ commandId: id, fingerprint: key, result: next });
        facts.tasks.appendEvent({ commandId: id, taskId: task.taskId, revision: next.revision, occurredAt: at, kind: 'cancel', summary: next.reason });
        return next;
      });
      const revoked = plan.grants.map(grant => facts.toolAuthorizations.revokeGrant(grant.grantId, at)!);
      for (const item of plan.schedules) facts.schedules.save({ ...item, state: 'paused', nextAt: null, updatedAt: at, revision: item.revision + 1 });
      const result = { commandId, deletedAt: at, preview };
      facts.projects.changeAvailability(projectId, true, at, commandId, key, result);
      return { plan, result, cancelled, revoked, scenes };
    });
    for (const { sessionId } of committed.plan.sessions) this.options.release(sessionId);
    for (const { sessionId } of committed.plan.sessions) events.publish({ type: 'session.changed', change: 'archived', session: sessions.get(sessionId), origin });
    for (const scene of committed.scenes) events.publish({ type: 'scene.changed', scene, origin });
    for (const grant of committed.revoked) events.publish({ type: 'grant.changed', change: 'revoked', grant, origin });
    for (const item of committed.plan.schedules) events.publish({ type: 'schedules.changed', id: item.scheduleId, origin });
    this.options.publishTasks(committed.cancelled, origin);
    this.changed(committed.plan.project, 'deleted', origin);
    return committed.result;
  }

  restore(projectId: string, { commandId }: RestoreProject, origin: WorkbenchChangeOrigin): RestoreProjectResponse {
    const { store } = this.options;
    const key = digest(['restore', projectId]);
    const replay = store.projects.lifecycleCommand(commandId);
    if (replay) {
      if (replay.fingerprint !== key || !checkSchema(RestoreProjectResponseSchema, replay.result)) throw new ProjectServiceError('COMMAND_ID_CONFLICT', '命令已用于不同操作。');
      return replay.result;
    }
    const previous = store.projects.history(projectId);
    if (!previous) throw new ProjectServiceError('NOT_FOUND', '项目不存在。');
    const unavailableDirectories = this.options.unavailableDirectories(previous);
    const result = store.projectTransaction(({ projects }) => {
      if (projects.get(projectId)) throw new ProjectDeletionConflict('项目已恢复。');
      if (projects.list().some(project => project.name.toLocaleLowerCase() === previous.name.toLocaleLowerCase())) {
        throw new ProjectDeletionConflict(`已有同名项目「${previous.name}」，请先给现有项目改名。`);
      }
      const at = new Date().toISOString();
      const result = { project: { ...previous, updatedAt: at }, commandId, unavailableDirectories };
      projects.changeAvailability(projectId, false, at, commandId, key, result);
      return result;
    });
    this.changed(result.project, 'restored', origin);
    return result;
  }

  private changed(project: Project, change: 'deleted' | 'restored', origin: WorkbenchChangeOrigin) {
    this.options.events.publish({ type: 'workspace.changed', origin, change,
      workspace: { workspaceId: project.projectId, name: project.name, project } });
    this.options.events.publish({ type: 'coordinator-project.changed' });
  }
}
