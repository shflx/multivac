import type { CoordinatorAssociatedProject, CoordinatorProjectState, SetCoordinatorProject, TaskProposalPayload } from '@multivac/contracts';
import { AssistantSessionServiceError } from './assistant-session-service.js';
import { InternalToolError } from '../modules/internal-tools/internal-tool.js';
import type { ProjectRepository } from '../modules/projects/project.js';

type AssociationRecord = Pick<SetCoordinatorProject, 'projectId' | 'revision'>;

interface CoordinatorProjectRepository {
  current(): AssociationRecord;
  command(commandId: string): AssociationRecord | undefined;
  append(command: SetCoordinatorProject): void;
}

export class CoordinatorProjectService {
  constructor(private readonly options: {
    repository: CoordinatorProjectRepository;
    projects: Pick<ProjectRepository, 'get' | 'list'>;
    withSessionLock: <T>(operation: () => T) => Promise<T>;
    isRunning: () => boolean;
    changed: () => void;
  }) {}

  associatedProject(): CoordinatorAssociatedProject {
    return this.describe(this.options.repository.current().projectId);
  }

  get(): CoordinatorProjectState {
    const { projectId, revision } = this.options.repository.current();
    return {
      revision, project: this.describe(projectId),
      projects: this.options.projects.list().map(({ projectId, name }) => ({ projectId, name })),
    };
  }

  set(command: SetCoordinatorProject): Promise<CoordinatorProjectState> {
    return this.options.withSessionLock(() => {
      const previous = this.options.repository.command(command.commandId);
      if (previous) {
        if (previous.projectId !== command.projectId || previous.revision !== command.revision) {
          throw new AssistantSessionServiceError('COMMAND_ID_CONFLICT', '同一关联命令不能使用不同参数。');
        }
        return this.get();
      }
      if (this.options.isRunning()) throw new AssistantSessionServiceError('COMMAND_STATE_MISMATCH', '全局 Multivac 正在运行，请等待结束后再更改关联项目。');
      if (this.options.repository.current().revision !== command.revision) {
        throw new AssistantSessionServiceError('PAGE_STATE_CONFLICT', '关联项目已在其他窗口更新，请核对后重试。');
      }
      if (this.describe(command.projectId)?.status === 'unavailable') {
        throw new AssistantSessionServiceError('INVALID_REQUEST', '该项目不存在或已不可用，请重新选择。');
      }
      this.options.repository.append(command);
      this.options.changed();
      return this.get();
    });
  }

  withTaskDefault(input: TaskProposalPayload): TaskProposalPayload {
    if (input.projectId !== undefined) return input;
    const project = this.associatedProject();
    if (!project) return input;
    if (project.status === 'unavailable') throw new InternalToolError(`当前关联项目（${project.projectId}）已不可用；请切换或解除关联，或明确指定本次任务归属。`);
    return { ...input, projectId: project.projectId };
  }

  private describe(projectId: string | null): CoordinatorAssociatedProject {
    if (projectId === null) return null;
    const project = this.options.projects.get(projectId);
    return project ? { projectId, name: project.name, status: 'available' } : { projectId, status: 'unavailable' };
  }
}
