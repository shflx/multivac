import { Check } from 'typebox/value';
import type { TSchema } from 'typebox';
import {
  DeletedProjectListResponseSchema,
  DeleteProjectResponseSchema,
  ProjectDeletionPreviewSchema,
  ProjectLifecycleConflictResponseSchema,
  RestoreProjectResponseSchema,
  type DeletedProject,
  type DeleteProject,
  type DeleteProjectResponse,
  type ProjectDeletionPreview,
  type RestoreProject,
  type RestoreProjectResponse,
} from '@multivac/contracts';
import { requestJson, type JsonRequestErrors } from './http.js';

/** 服务端明确拒绝：操作没有执行。确认内容已失效时带着最新的删除预览。 */
export class ProjectLifecycleRejection extends Error {
  constructor(message: string, readonly preview?: ProjectDeletionPreview) {
    super(message);
    this.name = 'ProjectLifecycleRejection';
  }
}

const UNREADABLE = '没有收到有效的服务端结果。';

const LIFECYCLE_ERRORS: JsonRequestErrors = {
  unreadable: () => new Error(UNREADABLE),
  failed: (body, status) => {
    const reported = (body as { error?: { message?: unknown } } | null)?.error?.message;
    const message = typeof reported === 'string' && reported ? reported : '项目操作失败，请重试。';
    // 5xx 可能发生在提交之后，不能当作“没有执行”。
    if (status >= 500) return new Error(message);
    return new ProjectLifecycleRejection(message,
      status === 409 && Check(ProjectLifecycleConflictResponseSchema, body) ? body.preview : undefined);
  },
  invalid: () => new Error(UNREADABLE),
};

function request<S extends TSchema>(path: string, schema: S, body?: object) {
  return requestJson(`/api/projects/${path}`, schema, body && {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }, LIFECYCLE_ERRORS);
}

export function previewProjectDeletion(projectId: string): Promise<ProjectDeletionPreview> {
  return request(`${encodeURIComponent(projectId)}/delete-preview`, ProjectDeletionPreviewSchema);
}

export function deleteProject(projectId: string, input: DeleteProject): Promise<DeleteProjectResponse> {
  return request(`${encodeURIComponent(projectId)}/delete`, DeleteProjectResponseSchema, input);
}

export async function listDeletedProjects(): Promise<DeletedProject[]> {
  return (await request('deleted', DeletedProjectListResponseSchema)).projects;
}

export function restoreProject(projectId: string, input: RestoreProject): Promise<RestoreProjectResponse> {
  return request(`${encodeURIComponent(projectId)}/restore`, RestoreProjectResponseSchema, input);
}
