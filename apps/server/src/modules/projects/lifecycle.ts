import type { DeletedProject, Project, Schedule, Task, TaskRun } from '@multivac/contracts';
import type { ProjectRepository } from './project.js';
import type { SubagentRepository } from '../agents/subagent-run.js';
import type { ManagedProcessRepository } from '../processes/managed-process.js';
import type { ScheduleRepository } from '../schedules/repository.js';
import type { AssistantCommandRepository } from '../sessions/assistant-turn.js';
import type { SessionRegistryRepository, WorkspaceSceneRepository } from '../sessions/session-registry.js';
import type { HumanRequestRepository } from '../tasks/human-request.js';
import type { TaskRepository } from '../tasks/task.js';
import type { TerminalRepository } from '../terminals/terminal-record.js';
import type { ToolAuthorizationRepository } from '../tool-authorization/tool-authorization.js';

/** 项目删除和恢复共用的事实边界，项目状态、关联变更和幂等回执在同一事务结算。 */
export interface ProjectLifecycleFacts {
  projects: Pick<ProjectRepository, 'get' | 'list'> & {
    deleted(): DeletedProject[];
    history(id: string): Project | undefined;
    generation(id: string): number;
    lifecycleCommand(id: string): { fingerprint: string; result: unknown } | undefined;
    changeAvailability(id: string, deleted: boolean, at: string, commandId: string, fingerprint: string, result: unknown): void;
  };
  sessions: Pick<SessionRegistryRepository, 'list'> & { archiveForProject(id: string, at: string, commandId: string): void };
  commands: Pick<AssistantCommandRepository, 'listNonTerminal'>;
  tasks: Pick<TaskRepository, 'get' | 'save' | 'saveCommand' | 'appendEvent'> & { forProject(id: string): Task[] };
  taskRuns: { unconfirmed(id: string): TaskRun[] };
  humanRequests: Required<Pick<HumanRequestRepository, 'listPending'>>;
  workspaceScenes: Pick<WorkspaceSceneRepository, 'get' | 'save'>;
  toolAuthorizations: Required<Pick<ToolAuthorizationRepository, 'listPending' | 'listGrants' | 'revokeGrant'>>;
  schedules: Pick<ScheduleRepository, 'unsettled' | 'save'> & { activeForProject(id: string): Schedule[] };
  terminals: Pick<TerminalRepository, 'list'>;
  subagents: Pick<SubagentRepository, 'unsettled'>;
  managedProcesses: Pick<ManagedProcessRepository, 'active'>;
}

export interface ProjectLifecycleStore extends ProjectLifecycleFacts {
  projectTransaction<T>(operation: (facts: ProjectLifecycleFacts) => T): T;
}
