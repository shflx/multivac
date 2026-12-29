import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ArtifactVersion, DeviceTaskDetail, HumanRequest, Task, TaskDetail, TaskList } from '@multivac/contracts';
import { accessError } from './remote-access.js';
import { deviceRouteStatus, deviceScope } from './remote-policy.js';

export class DeviceBusinessError extends Error {
  constructor(readonly status: 401 | 403 | 404) { super('当前设备无权访问此对象或操作。'); }
  send(response: ServerResponse) {
    accessError(response, this.status, this.status === 401 ? 'LOGIN_REQUIRED' : this.status === 404 ? 'NOT_FOUND' : 'ACCESS_DENIED', this.message);
  }
}

export function assertDeviceAccess(request: IncomingMessage, url: URL) {
  const scope = deviceScope(request);
  if (!scope) return;
  const status = deviceRouteStatus(request.method ?? '', url, scope);
  if (status !== 200) throw new DeviceBusinessError(status);
}

export function deviceTask(task: Task): Task {
  const { taskId, title, goal, projectId, scope, priority, acceptance, acceptanceCriteria, groupId,
    parentTaskId, dependencyIds, status, revision, sessionId, currentRunId, reason, nextStep,
    createdAt, updatedAt, completedAt, humanOnly, agentId, skill, budget, toolAutoReviewEnabled,
    toolAutoReviewRevision, acceptanceMode, pauseSource, feedback, executionTaskId, executionProgress,
    completionReport } = task;
  // 等待授权时 reason 会复制含目标路径的授权问题；原问题在 Inbox 按请求身份查看。
  return { taskId, title, goal, projectId, scope, priority, acceptance, acceptanceCriteria, groupId,
    parentTaskId, dependencyIds, status, revision, sessionId, currentRunId, reason: status === 'waiting' ? '等待处理' : reason, nextStep,
    createdAt, updatedAt, completedAt,
    ...(humanOnly !== undefined && { humanOnly }), ...(agentId && { agentId }), ...(skill && { skill }), ...(budget && { budget }),
    ...(toolAutoReviewEnabled !== undefined && { toolAutoReviewEnabled }), ...(toolAutoReviewRevision && { toolAutoReviewRevision }),
    ...(acceptanceMode && { acceptanceMode }), ...(pauseSource !== undefined && { pauseSource }),
    ...(feedback !== undefined && { feedback }), ...(executionTaskId && { executionTaskId }),
    ...(executionProgress && { executionProgress }), ...(completionReport && { completionReport }) };
}

export function deviceTaskList({ tasks, relations, total, nextOffset }: TaskList): TaskList {
  return { tasks: tasks.map(deviceTask), ...(relations && { relations }), total, nextOffset };
}

export function deviceArtifact(version: ArtifactVersion): ArtifactVersion {
  const { artifactId, versionId, taskId, runId, version: number, title, sourceKind, sha256, size,
    createdAt, status, feedback, checks } = version;
  return { artifactId, versionId, taskId, runId, version: number, title, sourceKind, sourcePath: null,
    fileKey: versionId, sha256, size, createdAt, status, feedback, checks };
}

export function deviceHuman(request: HumanRequest): HumanRequest {
  return request.recovery ? { ...request, recovery: { ...request.recovery, directory: null } } : request;
}

export function deviceTaskDetail(detail: TaskDetail, versions: ArtifactVersion[], dailyItemId: string | null): DeviceTaskDetail {
  const task = deviceTask(detail.task);
  task.artifactVersionId = versions.find(v => v.versionId === detail.task.artifactVersionId)?.versionId ?? null;
  return {
    task, dailyItemId, children: detail.children, totalChildren: detail.totalChildren, nextEventBefore: detail.nextEventBefore,
    events: detail.events.map(({ eventId, taskId, commandId, revision, kind, summary, occurredAt, task }) =>
      ({ eventId, taskId, commandId, revision, kind, summary, occurredAt, task: deviceTask(task) })),
    requests: (detail.requests ?? []).map(request => request.kind === 'authorization'
      ? { ...deviceHuman(request), question: '工具授权详情请在 Inbox 查看。' } : deviceHuman(request)), artifacts: versions.map(deviceArtifact),
    runs: (detail.runs ?? []).slice(0, 100).map(({ runId, taskId, sessionId, status, createdAt, updatedAt }) =>
      ({ runId, taskId, sessionId, status, createdAt, updatedAt })),
  };
}
