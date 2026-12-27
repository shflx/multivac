import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  CreateProjectSchema, DeleteProjectSchema, RestoreProjectSchema, ProjectIdSchema,
  CreateWorkspaceSessionSchema,
  MoveSessionToProjectSchema,
  SessionMovePreviewRequestSchema,
  PROJECT_BODY_LIMIT_BYTES,
  RenameWorkspaceSessionSchema, SessionToolReviewSchema,
  ResetWorkspaceSessionSchema,
  UpdateProjectSchema,
  WorkspaceSceneStateSchema,
  WORKSPACE_SESSION_BODY_LIMIT_BYTES,
  type AssistantApiErrorCode,
  type MoveSessionToProject,
} from '@multivac/contracts';
import { checkSchema as Check } from '../../modules/validation.js';
import {
  WorkspaceSessionService,
  WorkspaceSessionServiceError,
} from '../../application/workspace-session-service.js';
import { AssistantSessionServiceError } from '../../application/assistant-session-service.js';
import { ProjectService, ProjectServiceError } from '../../application/project-service.js';
import { ProjectDeletionConflict, type ProjectLifecycle } from '../../application/project-lifecycle.js';
import { accessError, type RemoteAccess } from './remote-access.js';
import { isRemoteRequest } from './remote-policy.js';
import { isMobileRequest } from './terminal-entry.js';
import { requestOrigin } from './window-origin.js';
import { readJsonBody, RequestBodyTooLargeError } from './json-body.js';

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};


function writeJson(response: ServerResponse, status: number, value: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, JSON_HEADERS);
  response.end(JSON.stringify(value));
}

function writeError(response: ServerResponse, status: number, code: AssistantApiErrorCode, message: string): void {
  writeJson(response, status, { error: { code, message } });
}

function errorStatus(code: AssistantApiErrorCode): number {
  switch (code) {
    case 'INVALID_REQUEST':
      return 400;
    case 'NOT_FOUND':
      return 404;
    case 'COMMAND_ID_CONFLICT':
    case 'SESSION_ID_CONFLICT':
      return 409;
    case 'WORKSPACE_SCENE_CONFLICT':
      return 412;
    case 'COMMAND_STATE_MISMATCH':
      return 422;
    case 'ASSISTANT_SESSION_BINDING_MISMATCH':
    case 'ASSISTANT_SESSION_RECOVERY_FAILED':
    case 'ASSISTANT_SESSION_UNAVAILABLE':
    case 'DEFAULT_MODEL_UNAVAILABLE':
      return 503;
    default:
      return 500;
  }
}


function isJson(request: IncomingMessage): boolean {
  return Boolean(request.headers['content-type']?.toLowerCase().startsWith('application/json'));
}

/** 读取项目接口的 JSON 请求体；不是 JSON 时直接回 415 并返回 undefined。 */
async function readProjectBody(request: IncomingMessage, response: ServerResponse, action: string): Promise<unknown> {
  if (!isJson(request)) {
    writeError(response, 415, 'INVALID_REQUEST', `${action}必须使用 application/json。`);
    return undefined;
  }
  return readJsonBody(request, PROJECT_BODY_LIMIT_BYTES);
}

type SessionAction = 'tool-auto-review' | 'reset' | 'archive' | 'archive/preview' | 'restore' | 'move-to-project' | 'move-to-project/preview';

/**
 * 解析 `/api/sessions/:id` 与其生命周期操作：`archive`、`archive/preview`（归档前的核对）、`restore`、
 * `move-to-project`（归入项目）与 `move-to-project/preview`（归入前的核对）；id 需 URL 解码。
 */
function sessionPath(pathname: string): { sessionId: string; action: SessionAction | null } | null {
  const match = /^\/api\/sessions\/([^/]+)(?:\/(archive(?:\/preview)?|restore|reset|tool-auto-review|move-to-project(?:\/preview)?))?$/u.exec(pathname);
  if (!match?.[1]) return null;
  try {
    return { sessionId: decodeURIComponent(match[1]), action: (match[2] as SessionAction | undefined) ?? null };
  } catch {
    return null;
  }
}

/**
 * 保存现场的 `If-Match`：基于哪个版本修改。接受 `7`、`"7"` 与 `W/"7"`；没有这个头（或为 `*`）时直接覆盖，
 * 返回 undefined；格式不对返回 null。
 */
function sceneBaseRevision(request: IncomingMessage): number | undefined | null {
  const value = request.headers['if-match'];
  if (value === undefined || value.trim() === '*') return undefined;
  const match = /^(?:W\/)?"?(0|[1-9][0-9]{0,15})"?$/u.exec(value.trim());
  return match ? Number(match[1]) : null;
}

/** 解析 `/api/workspaces/:id/scene`。 */
function scenePath(pathname: string): string | null {
  const match = /^\/api\/workspaces\/([^/]+)\/scene$/u.exec(pathname);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

/**
 * 解析 `/api/projects`、`/api/projects/preview` 与 `/api/projects/:id`。
 * `preview` 只接受 POST（新建前的核对），同名的 GET 按项目 id 读取。
 */
function projectPath(pathname: string): { projectId: string | null } | null {
  if (pathname === '/api/projects') return { projectId: null };
  const match = /^\/api\/projects\/([^/]+)$/u.exec(pathname);
  if (!match?.[1]) return null;
  try {
    return { projectId: decodeURIComponent(match[1]) };
  } catch {
    return null;
  }
}

/**
 * 工作区接口：工作区列表（含项目与目录）、项目（列出、读取、新建前核对、新建、更新）、
 * 会话注册表（列出、新建、改名、归档与恢复、归入项目）与工作区现场。
 */
export function createWorkspaceSessionRequestHandler(service: WorkspaceSessionService, projects: ProjectService, stopSession?: (sessionId: string, commandId: string) => Promise<void>, lifecycle?: { service: ProjectLifecycle; access: RemoteAccess }) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const workspaces = url.pathname === '/api/workspaces';
    const project = projectPath(url.pathname);
    const collection = url.pathname === '/api/sessions';
    const item = collection ? null : sessionPath(url.pathname);
    const sceneWorkspaceId = scenePath(url.pathname);
    const action = /^\/api\/projects\/([^/]+)\/(delete-preview|delete|restore)$/u.exec(url.pathname);
    const deleted = url.pathname === '/api/projects/deleted';
    if (!action && !workspaces && !project && !collection && !item && sceneWorkspaceId === null) return false;

    try {
      if (action || deleted) {
        const write = !!action && action[2] !== 'delete-preview';
        if (!lifecycle || isRemoteRequest(request) || isMobileRequest(request) || !lifecycle.access.allowsLocalEntry(request, write)) {
          accessError(response, 403, 'ACCESS_DENIED', '删除、查看已删除项目和恢复仅允许本机界面操作。');
          return true;
        }
        const id = action?.[1];
        if (url.search || request.method !== (write ? 'POST' : 'GET')) writeError(response, 400, 'INVALID_REQUEST', '项目操作请求无效。');
        else if (deleted) writeJson(response, 200, lifecycle.service.deleted());
        else if (!Check(ProjectIdSchema, id)) writeError(response, 400, 'INVALID_REQUEST', '项目编号无效。');
        else if (!write) writeJson(response, 200, lifecycle.service.preview(id));
        else {
          const body = await readProjectBody(request, response, '项目操作');
          if (body === undefined) return true;
          if (action?.[2] === 'delete' && Check(DeleteProjectSchema, body)) writeJson(response, 200, lifecycle.service.delete(id, body, requestOrigin(request)));
          else if (action?.[2] === 'restore' && Check(RestoreProjectSchema, body)) writeJson(response, 200, lifecycle.service.restore(id, body, requestOrigin(request)));
          else writeError(response, 400, 'INVALID_REQUEST', '项目操作参数无效。');
        }
        return true;
      }
      if (workspaces || project) {
        if (workspaces && request.method === 'GET') {
          writeJson(response, 200, projects.listWorkspaces());
        } else if (project?.projectId === null && request.method === 'GET') {
          writeJson(response, 200, projects.listProjects());
        } else if (project?.projectId && request.method === 'GET') {
          writeJson(response, 200, projects.getProject(project.projectId));
        } else if (
          (project?.projectId === null || project?.projectId === 'preview') && request.method === 'POST'
        ) {
          // 新建项目（或新建前的核对）：名称与可选的挂载目录；项目随之带一个同名工作区。
          const preview = project.projectId === 'preview';
          const body = await readProjectBody(request, response, '新建项目');
          if (body === undefined) return true;
          if (!Check(CreateProjectSchema, body)) {
            writeError(response, 400, 'INVALID_REQUEST', '新建项目请求体无效。');
            return true;
          }
          if (preview) writeJson(response, 200, projects.previewProject(body));
          else writeJson(response, 201, projects.createProject(body, requestOrigin(request)));
        } else if (project?.projectId && request.method === 'PATCH') {
          // 更新项目：名称、目录（挂载、卸载、主目录）与默认约束，只改给出的字段。
          const body = await readProjectBody(request, response, '更新项目');
          if (body === undefined) return true;
          if (!Check(UpdateProjectSchema, body)) {
            writeError(response, 400, 'INVALID_REQUEST', '更新项目请求体无效。');
            return true;
          }
          writeJson(response, 200, projects.updateProject(project.projectId, body, requestOrigin(request)));
        } else {
          writeError(response, 405, 'INVALID_REQUEST', '不支持的请求方法。');
        }
        return true;
      }
      if (sceneWorkspaceId !== null && request.method === 'GET') {
        writeJson(response, 200, service.getScene(sceneWorkspaceId));
        return true;
      }
      if (sceneWorkspaceId !== null && request.method === 'PUT') {
        if (!isJson(request)) {
          writeError(response, 415, 'INVALID_REQUEST', '工作区现场必须使用 application/json。');
          return true;
        }
        const baseRevision = sceneBaseRevision(request);
        if (baseRevision === null) {
          writeError(response, 400, 'INVALID_REQUEST', 'If-Match 必须是现场版本号。');
          return true;
        }
        const body = await readJsonBody(request, WORKSPACE_SESSION_BODY_LIMIT_BYTES);
        if (!Check(WorkspaceSceneStateSchema, body)) {
          writeError(response, 400, 'INVALID_REQUEST', '工作区现场请求体无效。');
          return true;
        }
        writeJson(response, 200, service.saveScene(sceneWorkspaceId, body, {
          ...(baseRevision === undefined ? {} : { baseRevision }),
          origin: requestOrigin(request),
        }));
        return true;
      }
      if (sceneWorkspaceId !== null) {
        writeError(response, 405, 'INVALID_REQUEST', '不支持的请求方法。');
        return true;
      }
      if (collection && request.method === 'GET') {
        // `?archived=include` 时一并返回已归档会话；缺省只列未归档会话。
        const archived = url.searchParams.get('archived');
        if (archived !== null && archived !== 'include') {
          writeError(response, 400, 'INVALID_REQUEST', 'archived 只支持 include。');
          return true;
        }
        // `?workspace=<id>` 列出指定工作区，`?workspace=all` 跨全部工作区；缺省为默认工作区。
        const workspace = url.searchParams.get('workspace');
        if (workspace === '') {
          writeError(response, 400, 'INVALID_REQUEST', 'workspace 不能为空。');
          return true;
        }
        writeJson(response, 200, service.list({
          includeArchived: archived === 'include',
          ...(workspace === null ? {} : { workspaceId: workspace === 'all' ? null : workspace }),
        }));
        return true;
      }
      if (collection && request.method === 'POST') {
        if (!isJson(request)) {
          writeError(response, 415, 'INVALID_REQUEST', '新建会话必须使用 application/json。');
          return true;
        }
        const body = await readJsonBody(request, WORKSPACE_SESSION_BODY_LIMIT_BYTES);
        if (!Check(CreateWorkspaceSessionSchema, body)) {
          writeError(response, 400, 'INVALID_REQUEST', '新建会话请求体无效。');
          return true;
        }
        const result = await service.create(body, requestOrigin(request));
        writeJson(response, result.created ? 201 : 200, result.session);
        return true;
      }
      if (item?.action === 'tool-auto-review' && request.method === 'PATCH') {
        if (!isJson(request)) {
          writeError(response, 415, 'INVALID_REQUEST', '修改工具审核设置必须使用 application/json。');
          return true;
        }
        const body = await readJsonBody(request, WORKSPACE_SESSION_BODY_LIMIT_BYTES);
        if (!Check(SessionToolReviewSchema, body)) {
          writeError(response, 400, 'INVALID_REQUEST', '工具审核设置无效。');
          return true;
        }
        writeJson(response, 200, service.setToolReview(item.sessionId, body, requestOrigin(request)));
        return true;
      }
      if (item && item.action === null && request.method === 'PATCH') {
        if (!isJson(request)) {
          writeError(response, 415, 'INVALID_REQUEST', '会话改名必须使用 application/json。');
          return true;
        }
        const body = await readJsonBody(request, WORKSPACE_SESSION_BODY_LIMIT_BYTES);
        if (!Check(RenameWorkspaceSessionSchema, body)) {
          writeError(response, 400, 'INVALID_REQUEST', '会话改名请求体无效。');
          return true;
        }
        writeJson(response, 200, service.rename(item.sessionId, body.title, requestOrigin(request)));
        return true;
      }
      if (item && item.action === 'archive/preview' && request.method === 'GET') {
        // 归档前的核对：临时目录里的文件与保留时长，归档确认卡据此提示一次；不做任何修改。
        writeJson(response, 200, service.previewArchive(item.sessionId));
        return true;
      }
      if (item && item.action === 'reset' && request.method === 'POST') {
        if (!isJson(request)) {
          writeError(response, 415, 'INVALID_REQUEST', '重置会话必须使用 application/json。');
          return true;
        }
        const body = await readJsonBody(request, WORKSPACE_SESSION_BODY_LIMIT_BYTES);
        if (!Check(ResetWorkspaceSessionSchema, body)) {
          writeError(response, 400, 'INVALID_REQUEST', '重置会话请求体无效。');
          return true;
        }
        writeJson(response, 200, await service.reset(item.sessionId, body, requestOrigin(request)));
        return true;
      }
      if (item && item.action === 'archive' && request.method === 'POST') {
        if (service.isRunning(item.sessionId)) throw new WorkspaceSessionServiceError('COMMAND_STATE_MISMATCH', '会话正在运行，请先停止后再归档。');
        await stopSession?.(item.sessionId, `archive-stop:${randomUUID()}`);
        writeJson(response, 200, service.archive(item.sessionId, requestOrigin(request)));
        return true;
      }
      if (item && item.action === 'restore' && request.method === 'POST') {
        writeJson(response, 200, service.restore(item.sessionId, requestOrigin(request)));
        return true;
      }
      if (item && (item.action === 'move-to-project' || item.action === 'move-to-project/preview') && request.method === 'POST') {
        // 归入项目（或归入前的核对）：只能由用户在界面的确认卡上确认后经这里完成，不作为 Agent 工具提供。
        const preview = item.action === 'move-to-project/preview';
        if (!isJson(request)) {
          writeError(response, 415, 'INVALID_REQUEST', '归入项目必须使用 application/json。');
          return true;
        }
        const body = await readJsonBody(request, WORKSPACE_SESSION_BODY_LIMIT_BYTES);
        if (preview ? !Check(SessionMovePreviewRequestSchema, body) : !Check(MoveSessionToProjectSchema, body)) {
          writeError(response, 400, 'INVALID_REQUEST', '归入项目请求体无效。');
          return true;
        }
        const { projectId } = body as { projectId: string };
        writeJson(response, 200, preview
          ? service.previewMoveToProject(item.sessionId, projectId)
          : await service.moveToProject(item.sessionId, body as MoveSessionToProject, requestOrigin(request)));
        return true;
      }
      // 其余 `/api/sessions/:id/...` 路径由会话级接口处理。
      return false;
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        writeError(response, 413, 'BODY_TOO_LARGE', '请求体超过大小限制。');
      } else if (error instanceof ProjectDeletionConflict) {
        writeJson(response, 409, { error: { code: 'COMMAND_STATE_MISMATCH', message: error.message }, preview: error.preview });
      } else if (error instanceof SyntaxError) {
        writeError(response, 400, 'INVALID_REQUEST', '请求体不是有效 JSON。');
      } else if (
        error instanceof WorkspaceSessionServiceError || error instanceof AssistantSessionServiceError ||
        error instanceof ProjectServiceError
      ) {
        writeError(response, errorStatus(error.code), error.code, error.message);
      } else {
        writeError(response, 500, 'INTERNAL_ERROR', '服务处理请求时发生内部错误。');
      }
      return true;
    }
  };
}
