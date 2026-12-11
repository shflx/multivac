import { Type } from 'typebox';
import { ProjectIdSchema, PROJECT_NAME_MAX_LENGTH } from './project.js';

export const COORDINATOR_PROJECT_PATH = '/api/assistant/project-association';
const revision = Type.Integer({ minimum: 0 });
const projectLabel = Type.Object({ projectId: ProjectIdSchema, name: Type.String({ minLength: 1, maxLength: PROJECT_NAME_MAX_LENGTH }) }, { additionalProperties: false });
const associatedProject = Type.Union([
  Type.Null(),
  Type.Object({ ...projectLabel.properties, status: Type.Literal('available') }, { additionalProperties: false }),
  Type.Object({ projectId: ProjectIdSchema, status: Type.Literal('unavailable') }, { additionalProperties: false }),
]);
export type CoordinatorAssociatedProject = Type.Static<typeof associatedProject>;

export const CoordinatorProjectStateSchema = Type.Object({
  revision, project: associatedProject, projects: Type.Array(projectLabel),
}, { additionalProperties: false });
export type CoordinatorProjectState = Type.Static<typeof CoordinatorProjectStateSchema>;

export const SetCoordinatorProjectSchema = Type.Object({
  commandId: Type.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._:-]+$' }),
  revision, projectId: Type.Union([ProjectIdSchema, Type.Null()]),
}, { additionalProperties: false });
export type SetCoordinatorProject = Type.Static<typeof SetCoordinatorProjectSchema>;
