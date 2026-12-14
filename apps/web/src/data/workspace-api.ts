import {
  CreateProjectResponseSchema,
  ProjectPreviewResponseSchema,
  SessionArchivePreviewSchema,
  SessionMovePreviewSchema,
  SessionMoveResultSchema,
  SessionResetResultSchema,
  SessionRestoreResultSchema,
  UpdateProjectResponseSchema,
  WorkspaceListResponseSchema,
  WorkspaceSceneSchema,
  WorkspaceSessionListResponseSchema,
  WorkspaceSessionSchema,
  type AssistantQuote,
  type CreateProject,
  type CreateProjectResponse,
  type MoveSessionToProject,
  type ProjectPreviewResponse,
  type SessionArchivePreview,
  type SessionMovePreview,
  type SessionMoveResult,
  type SessionResetResult,
  type SessionRestoreResult,
  type SessionToolReview,
  type UpdateProject,
  type UpdateProjectResponse,
  type Workspace,
  type WorkspaceScene,
  type WorkspaceSceneState,
  type WorkspaceSession,
  type WorkspaceSessionListResponse,
} from '@multivac/contracts';
import { fetchJson } from './assistant-api.js';

const JSON_HEADERS = { 'content-type': 'application/json' };

function sessionPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}`;
}

/** 全部工作区：项目工作区（带项目与目录）在前，默认工作区在最后。 */
export async function listWorkspaces(): Promise<Workspace[]> {
  return (await fetchJson('/api/workspaces', undefined, WorkspaceListResponseSchema)).workspaces;
}

/** 新建项目前的核对：服务端按新建的规则校验名称与目录，返回将使用的目录，不创建任何东西。 */
export function previewProject(input: CreateProject, signal?: AbortSignal): Promise<ProjectPreviewResponse> {
  return fetchJson('/api/projects/preview', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(input),
    ...(signal ? { signal } : {}),
  }, ProjectPreviewResponseSchema);
}

/** 新建项目：不给 directory 时创建托管目录；返回项目与随之出现的同名工作区。 */
export function createProject(input: CreateProject): Promise<CreateProjectResponse> {
  return fetchJson('/api/projects', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(input),
  }, CreateProjectResponseSchema);
}

/** 更新项目的名称、目录（按顺序给出全部路径，第一个为主目录）与默认约束，只改给出的字段。 */
export function updateProject(projectId: string, input: UpdateProject): Promise<UpdateProjectResponse> {
  return fetchJson(`/api/projects/${encodeURIComponent(projectId)}`, {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify(input),
  }, UpdateProjectResponseSchema);
}

/**
 * 列出工作会话，按创建时间升序：缺省为默认工作区，allWorkspaces 时跨全部工作区；
 * includeArchived 时一并返回已归档会话（archivedAt 非空）。
 */
export function listWorkspaceSessions(
  options: { includeArchived?: boolean; allWorkspaces?: boolean } = {},
): Promise<WorkspaceSessionListResponse> {
  const query = new URLSearchParams();
  if (options.allWorkspaces) query.set('workspace', 'all');
  if (options.includeArchived) query.set('archived', 'include');
  const search = query.toString();
  return fetchJson(`/api/sessions${search ? `?${search}` : ''}`, undefined, WorkspaceSessionListResponseSchema);
}

/**
 * sessionId 由调用方生成并作为幂等键；网络重试使用同一 id 不会重复新建。
 * workspaceId 为新会话所在的工作区（项目工作区中的会话使用项目目录）；
 * 带 parent 时为栈式深入：基于父会话中选中的内容新建子会话，子会话留在父会话的工作区。
 */
export function createWorkspaceSession(
  sessionId: string,
  title: string,
  options: { workspaceId?: string; parent?: { sessionId: string; quote: AssistantQuote } } = {},
): Promise<WorkspaceSession> {
  return fetchJson('/api/sessions', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ sessionId, title, ...options }),
  }, WorkspaceSessionSchema);
}

export function renameWorkspaceSession(sessionId: string, title: string): Promise<WorkspaceSession> {
  return fetchJson(sessionPath(sessionId), {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify({ title }),
  }, WorkspaceSessionSchema);
}

/** 修改工作会话的工具自动审核开关；revision 为读到的设置版本，已被别处修改时返回冲突。 */
export function setSessionToolReview(sessionId: string, setting: SessionToolReview): Promise<WorkspaceSession> {
  return fetchJson(`${sessionPath(sessionId)}/tool-auto-review`, {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify(setting),
  }, WorkspaceSessionSchema);
}

/** 归档前的核对：会话的工作目录，是临时目录时其中的条目，以及当前的保留时长；不做任何修改。 */
export function previewSessionArchive(sessionId: string): Promise<SessionArchivePreview> {
  return fetchJson(`${sessionPath(sessionId)}/archive/preview`, undefined, SessionArchivePreviewSchema);
}

export function archiveWorkspaceSession(sessionId: string): Promise<WorkspaceSession> {
  return fetchJson(`${sessionPath(sessionId)}/archive`, { method: 'POST' }, WorkspaceSessionSchema);
}

/**
 * 重置工作会话：以相同的名称、归属与工作配置新建会话并原位替换，原会话归档；不继承对话历史。
 * commandId 是幂等键：结果未知时以同一 id 重试，服务端返回同一结果，不会重复新建或归档。
 */
export function resetWorkspaceSession(sessionId: string, commandId: string): Promise<SessionResetResult> {
  return fetchJson(`${sessionPath(sessionId)}/reset`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ commandId }),
  }, SessionResetResultSchema);
}

/**
 * 恢复已归档的会话：回到原工作区，重复恢复返回同一结果。
 * 临时目录在归档期间已到期移到废纸篓时，服务端重建空目录，结果中写明移走的时间与位置。
 */
export function restoreWorkspaceSession(sessionId: string): Promise<SessionRestoreResult> {
  return fetchJson(`${sessionPath(sessionId)}/restore`, { method: 'POST' }, SessionRestoreResultSchema);
}

/** 归入项目前的核对：原目录与项目目录、会话此刻是否在运行、临时目录中的条目与重名，不做任何修改。 */
export function previewSessionMove(sessionId: string, projectId: string, signal?: AbortSignal): Promise<SessionMovePreview> {
  return fetchJson(`${sessionPath(sessionId)}/move-to-project/preview`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ projectId }),
    ...(signal ? { signal } : {}),
  }, SessionMovePreviewSchema);
}

/** 归入项目：会话移到项目的同名工作区、改在项目目录中继续；会话正在运行时服务端拒绝。 */
export function moveSessionToProject(sessionId: string, input: MoveSessionToProject): Promise<SessionMoveResult> {
  return fetchJson(`${sessionPath(sessionId)}/move-to-project`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(input),
  }, SessionMoveResultSchema);
}

export function getWorkspaceScene(workspaceId: string): Promise<WorkspaceScene> {
  return fetchJson(`/api/workspaces/${encodeURIComponent(workspaceId)}/scene`, undefined, WorkspaceSceneSchema);
}

/**
 * 保存工作区现场。baseRevision 是本窗口所知的现场版本（经 If-Match 声明）：服务端现场已在别处改过且内容不同时
 * 返回 412（WORKSPACE_SCENE_CONFLICT），以服务端为准。keepalive 用于页面离开时的最后一次保存。
 */
export function putWorkspaceScene(
  workspaceId: string,
  scene: WorkspaceSceneState,
  options: { baseRevision: number; keepalive?: boolean },
): Promise<WorkspaceScene> {
  return fetchJson(`/api/workspaces/${encodeURIComponent(workspaceId)}/scene`, {
    method: 'PUT',
    headers: { ...JSON_HEADERS, 'if-match': `"${options.baseRevision}"` },
    body: JSON.stringify(scene),
    keepalive: options.keepalive ?? false,
  }, WorkspaceSceneSchema);
}
