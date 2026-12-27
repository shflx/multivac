import { Type } from 'typebox';

/**
 * 项目属于执行层：回答“任务在哪里做、能动什么”。每个项目至少有一个目录，
 * 并自动带一个同名工作区；不属于项目的会话在默认工作区中，使用各自的临时目录。
 */
export const PROJECT_NAME_MAX_LENGTH = 80;
export const PROJECT_DEFAULT_CONSTRAINTS_MAX_LENGTH = 4_000;
export const PROJECT_BODY_LIMIT_BYTES = 16 * 1024;
/** 一个项目最多挂载的目录数。 */
export const PROJECT_DIRECTORY_MAX_COUNT = 20;

/** 以下四条目录说明供模型提示词和工具说明使用，界面和回执另用短文案；说明不代表授权来源。 */
export const PROJECT_FILE_SCOPE_NOTE = '项目内的工作会话与使用共用执行后端的新任务运行可直接读取、编辑和写入当前已确认的主目录、附加目录及合法子目录，也可用 bash 的 cwd 指定本次执行目录；挂载、卸载和会话归属变化对后续文件及 bash 调用生效。';
export const PROJECT_CWD_CHANGE_NOTE = '主目录用于新建会话的默认工作目录；调整主目录不会迁移已有会话的工作目录。bash 省略 cwd 时仍在原会话目录执行，指定 cwd 只改变本次启动位置，不提供文件系统隔离。';
export const PROJECT_UNMOUNT_NOTE = '卸载仅移除项目挂载这一权限来源；已有会话工作目录和有效的独立授权仍按原规则生效。';
export const PROJECT_SCOPE_LIMIT_NOTE = '项目目录规则适用于工作会话与使用共用执行后端的新任务运行，旧隔离运行、全局 Multivac、书伴和笔记助手维持原范围；文件独立授权不授予 bash 执行目录许可。';

/** 项目 id 由服务端生成；项目的同名工作区使用同一个 id。 */
export const ProjectIdSchema = Type.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._:-]+$' });

/**
 * 项目目录的来源：
 * - managed：没有挂载目录时由 Multivac 托管的目录（工作文件根目录下 `projects/<项目名>/`）；
 * - mounted：用户挂载的已有目录。
 */
export const ProjectDirectoryKindSchema = Type.Union([Type.Literal('managed'), Type.Literal('mounted')]);
export type ProjectDirectoryKind = Type.Static<typeof ProjectDirectoryKindSchema>;

export const ProjectDirectorySchema = Type.Object(
  {
    kind: ProjectDirectoryKindSchema,
    /** 绝对路径。 */
    path: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);
export type ProjectDirectory = Type.Static<typeof ProjectDirectorySchema>;

const Timestamp = Type.String({ minLength: 1 });

export const ProjectSchema = Type.Object(
  {
    projectId: ProjectIdSchema,
    name: Type.String({ minLength: 1, maxLength: PROJECT_NAME_MAX_LENGTH }),
    /** 项目目录，至少一个；第一个是主目录，项目中新建的会话以它为工作目录。 */
    directories: Type.Array(ProjectDirectorySchema, { minItems: 1 }),
    /** 默认约束：项目内会话遵守的长期约定，目前按文本保存。 */
    defaultConstraints: Type.String({ maxLength: PROJECT_DEFAULT_CONSTRAINTS_MAX_LENGTH }),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  },
  { additionalProperties: false },
);
export type Project = Type.Static<typeof ProjectSchema>;

/**
 * 工作区属于注意力层：只决定“把哪些会话放在一起看”。项目工作区与项目同名、同 id；
 * 默认工作区不属于任何项目（project 为 null）。
 */
export const WorkspaceSchema = Type.Object(
  {
    workspaceId: Type.String({ minLength: 1 }),
    name: Type.String({ minLength: 1 }),
    project: Type.Union([ProjectSchema, Type.Null()]),
  },
  { additionalProperties: false },
);
export type Workspace = Type.Static<typeof WorkspaceSchema>;

/** 项目工作区按创建顺序在前，默认工作区在最后。 */
export const WorkspaceListResponseSchema = Type.Object(
  { workspaces: Type.Array(WorkspaceSchema) },
  { additionalProperties: false },
);
export type WorkspaceListResponse = Type.Static<typeof WorkspaceListResponseSchema>;

export const ProjectListResponseSchema = Type.Object(
  { projects: Type.Array(ProjectSchema) },
  { additionalProperties: false },
);
export type ProjectListResponse = Type.Static<typeof ProjectListResponseSchema>;

export const CreateProjectSchema = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: PROJECT_NAME_MAX_LENGTH }),
    /** 挂载的已有目录（绝对路径）；不填时创建托管目录。 */
    directory: Type.Optional(Type.String({ minLength: 1 })),
    defaultConstraints: Type.Optional(Type.String({ maxLength: PROJECT_DEFAULT_CONSTRAINTS_MAX_LENGTH })),
  },
  { additionalProperties: false },
);
export type CreateProject = Type.Static<typeof CreateProjectSchema>;

/** 新建项目的结果：项目与随之出现的同名工作区。 */
export const CreateProjectResponseSchema = Type.Object(
  { project: ProjectSchema, workspace: WorkspaceSchema },
  { additionalProperties: false },
);
export type CreateProjectResponse = Type.Static<typeof CreateProjectResponseSchema>;

/**
 * 新建项目前的核对：服务端按与新建相同的规则校验名称与目录，返回将要使用的目录（类型与规范化后的路径，
 * 托管目录含重名后缀），但不创建任何东西。确认卡据此展示目录与类型。
 */
export const ProjectPreviewResponseSchema = Type.Object(
  { name: Type.String({ minLength: 1 }), directory: ProjectDirectorySchema },
  { additionalProperties: false },
);
export type ProjectPreviewResponse = Type.Static<typeof ProjectPreviewResponseSchema>;

/**
 * 更新项目：只改给出的字段，至少给出一项。
 * - name：改名，同名工作区随之改名；
 * - directories：更新后的全部目录路径，按顺序排列，第一个为主目录。已有的目录保持原类型；
 *   新出现的路径按挂载目录校验；未列出的目录被卸载（目录本身不删除）。至少保留一个；
 * - defaultConstraints：默认约束文本。
 * 已有会话的工作目录不随之改变，之后新建的会话使用新的主目录。
 */
export const UpdateProjectSchema = Type.Object(
  {
    name: Type.Optional(Type.String({ minLength: 1, maxLength: PROJECT_NAME_MAX_LENGTH })),
    directories: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: PROJECT_DIRECTORY_MAX_COUNT })),
    defaultConstraints: Type.Optional(Type.String({ maxLength: PROJECT_DEFAULT_CONSTRAINTS_MAX_LENGTH })),
  },
  { additionalProperties: false, minProperties: 1 },
);
export type UpdateProject = Type.Static<typeof UpdateProjectSchema>;

/** 更新项目的结果：更新后的项目与同名工作区（名称随项目）。 */
export const UpdateProjectResponseSchema = CreateProjectResponseSchema;
export type UpdateProjectResponse = CreateProjectResponse;

/** 名称去掉首尾空白后才计算长度；全空白视为未填写。 */
export function normalizeProjectName(name: string): string | null {
  const normalized = name.trim();
  if (!normalized || normalized.length > PROJECT_NAME_MAX_LENGTH) return null;
  return normalized;
}

const LifecycleCommand = { commandId: ProjectIdSchema };
const Fingerprint = Type.String({ pattern: '^[0-9a-f]{64}$' });
export const DeleteProjectSchema = Type.Object({
  ...LifecycleCommand, name: ProjectSchema.properties.name, fingerprint: Fingerprint,
}, { additionalProperties: false });
export type DeleteProject = Type.Static<typeof DeleteProjectSchema>;
export const RestoreProjectSchema = Type.Object(LifecycleCommand, { additionalProperties: false });
export type RestoreProject = Type.Static<typeof RestoreProjectSchema>;

export const ProjectDeletionBlockerSchema = Type.Object({
  kind: Type.Union([Type.Literal('session'), Type.Literal('task'), Type.Literal('process'),
    Type.Literal('terminal'), Type.Literal('subagent'), Type.Literal('occurrence')]),
  id: Type.String(), title: Type.String(), reason: Type.String(),
}, { additionalProperties: false });
export type ProjectDeletionBlocker = Type.Static<typeof ProjectDeletionBlockerSchema>;
const Count = Type.Integer({ minimum: 0 });
export const ProjectDeletionPreviewSchema = Type.Object({
  projectId: ProjectIdSchema, name: ProjectSchema.properties.name, fingerprint: Fingerprint,
  blockers: Type.Array(ProjectDeletionBlockerSchema),
  archiveSessions: Count, cancelTasks: Count, revokeGrants: Count, pauseSchedules: Count,
  retainedDirectories: Type.Array(Type.Object({
    kind: Type.Union([Type.Literal('managed'), Type.Literal('resources')]), path: Type.String(),
  }, { additionalProperties: false })),
}, { additionalProperties: false });
export type ProjectDeletionPreview = Type.Static<typeof ProjectDeletionPreviewSchema>;
export const DeletedProjectSchema = Type.Object({ ...ProjectSchema.properties, deletedAt: Timestamp }, { additionalProperties: false });
export type DeletedProject = Type.Static<typeof DeletedProjectSchema>;
export const DeletedProjectListResponseSchema = Type.Object({ projects: Type.Array(DeletedProjectSchema) }, { additionalProperties: false });
export type DeletedProjectListResponse = Type.Static<typeof DeletedProjectListResponseSchema>;
export const DeleteProjectResponseSchema = Type.Object({
  ...LifecycleCommand, deletedAt: Timestamp, preview: ProjectDeletionPreviewSchema,
}, { additionalProperties: false });
export type DeleteProjectResponse = Type.Static<typeof DeleteProjectResponseSchema>;
export const RestoreProjectResponseSchema = Type.Object({
  ...LifecycleCommand, project: ProjectSchema, unavailableDirectories: Type.Array(ProjectDirectorySchema),
}, { additionalProperties: false });
export type RestoreProjectResponse = Type.Static<typeof RestoreProjectResponseSchema>;

/** 409：确认内容已失效时一并返回当前预览；命令冲突和恢复重名没有预览。 */
export const ProjectLifecycleConflictResponseSchema = Type.Object({
  error: Type.Object({ code: Type.Union([Type.Literal('COMMAND_STATE_MISMATCH'), Type.Literal('COMMAND_ID_CONFLICT')]), message: Type.String() }),
  preview: Type.Optional(ProjectDeletionPreviewSchema),
}, { additionalProperties: false });
export type ProjectLifecycleConflictResponse = Type.Static<typeof ProjectLifecycleConflictResponseSchema>;
