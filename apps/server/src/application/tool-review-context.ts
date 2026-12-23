import { GLOBAL_ASSISTANT_SESSION_ID, type ToolAuthorizationRequest, type WorkingDirectory } from '@multivac/contracts';
import type { ReviewContext } from '../modules/tool-authorization/review-policy.js';
import type { SqliteAssistantStore } from '../storage/sqlite-assistant-store.js';
import { toolReviewModelRevision } from './preferences-service.js';
import type { AssistantTurnCommandService } from './assistant-turn-command-service.js';

export function recentUserIntent(history: ReturnType<AssistantTurnCommandService['currentReviewIntent']>) {
  const latest = history.at(-1);
  let text = '';
  if (latest?.text.trim()) {
    for (const item of history.slice().reverse()) {
      const line = `[${item.at}] ${item.text}`;
      const next = text ? `${line}\n${text}` : line;
      if (Buffer.byteLength(next) > 4096) break;
      text = next;
    }
  }
  return { ...(latest ? { latestUserCommandId: latest.commandId } : {}), intent: { kind: 'work' as const, text } };
}

export function toolReviewContext(request: ToolAuthorizationRequest, profileId: string | null,
  store: Pick<SqliteAssistantStore, 'preferences' | 'sessions' | 'commands' | 'bindings' | 'workspaces' | 'taskRuns' | 'tasks' | 'schedules' | 'subagents'>,
  commands: Pick<AssistantTurnCommandService, 'currentPromptCommandId' | 'currentReviewIntent'> | undefined,
  ownerId: string,
  roots: (id: string, directory: WorkingDirectory) => readonly string[],
): ReviewContext | undefined {
  const { sessionId, commandId, workingDirectory } = request;
  if (!profileId || !commandId || sessionId === GLOBAL_ASSISTANT_SESSION_ID || commands?.currentPromptCommandId() !== commandId) return;
  const session = store.sessions.get(sessionId);
  if (session?.kind !== 'work' || session.host || session.archivedAt || session.workingDirectory?.path !== workingDirectory.path ||
      session.workingDirectory.kind !== workingDirectory.kind || store.schedules.bySession(sessionId) || store.subagents.bySession(sessionId)) return;
  const command = store.commands.get(commandId);
  if (command?.assistantSessionId !== sessionId || !command.runtimeSessionId || !['running', 'handed_to_pi'].includes(command.status) ||
      store.bindings.get(sessionId)?.runtimeSessionId !== command.runtimeSessionId) return;
  const workspace = store.workspaces.get(session.workspaceId);
  if (!workspace) return;
  const base = { profileId, modelRevision: toolReviewModelRevision(store.preferences), runtimeSessionId: command.runtimeSessionId, confirmedRoots: [...roots(sessionId, workingDirectory)],
    projectId: workspace.project?.projectId ?? null };
  const run = store.taskRuns.bySession(sessionId);
  if (run) {
    if (run.ownerId !== ownerId || run.executionMode !== 'workspace' || run.commandId !== commandId || run.sessionId !== sessionId || run.status !== 'running' ||
        run.directory?.path !== workingDirectory.path || run.directory.kind !== workingDirectory.kind || run.stopIntent || run.stopConfirmed || run.executionEndedAt || run.cascadeCancelAt) return;
    const task = store.tasks.get(run.taskId);
    if (!task?.toolAutoReviewEnabled || task.currentRunId !== run.runId || task.sessionId !== sessionId || task.deletedAt ||
        task.goal !== run.goal || task.scope !== run.scope || task.projectId !== run.projectId ||
        task.pauseSource === 'user' || !['running', 'waiting'].includes(task.status)) return;
    return { ...base, owner: `task:${task.taskId}:${run.runId}:${task.toolAutoReviewRevision ?? 0}`, intent: { kind: 'task', text: task.goal, scope: task.scope } };
  }
  if (!session.toolAutoReview?.enabled || ['task-isolated', 'worktree'].includes(workingDirectory.kind)) return;
  return { ...base, owner: `work:${sessionId}:${session.toolAutoReview.revision}`, ...recentUserIntent(commands.currentReviewIntent()) };
}
