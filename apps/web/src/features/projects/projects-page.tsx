import { createPortal } from 'react-dom';
import { Tooltip } from '../../components/tooltip.js';
import { McpScope } from '../mcp/mcp-scope.js';
import { ProjectSkillsScope } from '../skills/project-skills-scope.js';
import {
  AlertCircle,
  Folder,
  FolderMinus,
  FolderPlus,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import {
  normalizeProjectName,
  type DeletedProject,
  type ProjectDeletionBlocker,
  type ProjectDeletionPreview,
  type WorkspaceSession,
  PROJECT_DEFAULT_CONSTRAINTS_MAX_LENGTH,
  PROJECT_NAME_MAX_LENGTH,
  type Project,
  type UpdateProject,
} from '@multivac/contracts';
import { useConfirm } from '../../components/confirm-card.js';
import { useDiscardGuard, useReportDirty } from '../../components/discard-guard.js';
import { SavedMark, useSavedFlash } from '../../components/saved-mark.js';
import { updateProject } from '../../data/workspace-api.js';
import { GrantList } from '../authorizations/grant-list.js';
import { useApplyProjectLifecycle } from '../workbench/workbench-sync-provider.js';
import { useDeletedProjects, useWorkspaces, useWorkspaceSessions, useWorkspaceStores } from '../workspace/workspace-sessions-provider.js';
import { workspaceSummary } from '../workspace/workspaces.js';
import { DeleteProjectCard } from './delete-project-card.js';
import { DeleteProjectSection } from './delete-project-section.js';
import { DeletedProjectsView } from './deleted-projects-view.js';
import { ProjectLifecycleNotice, type LifecycleNotice } from './project-lifecycle-notice.js';
import { RestoreProjectCard } from './restore-project-card.js';
import { NewProjectCard } from './new-project-card.js';
import { ProjectResources } from './project-resources.js';
import { MOUNT_DIRECTORY_NOTES, unmountDirectoryNotes } from './project-card-fields.js';
import {
  DIRECTORY_CHANGE_NOTE,
  directoryName,
  directoryPaths,
  displayPath,
  mountPathError,
  PROJECT_DIRECTORY_KINDS,
  projectsOf,
} from './project-directories.js';

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/** 从别处（工作区切换菜单的“项目设置”）打开本页：projectId 为要选中的项目；id 递增表示一次新的打开。 */
export interface ProjectSettingsRequest {
  id: number;
  projectId: string | null;
  /** 直接显示已删除项目（归档页的“查看已删除项目”）。 */
  deleted?: boolean;
}

interface ProjectsPageProps {
  /** 页面是否正在显示；变为可见时重新读取记住的授权。 */
  active: boolean;
  /** 确认卡打开后若窗口收窄，管理页会隐藏，仅把操作结果送到可见的窄屏提示区。 */
  noticeHost: HTMLElement | null;
  request?: ProjectSettingsRequest | null;
  /** 选中的项目变化时报告给外壳：管理中的 Multivac 侧栏把它作为“正在看”的对象。 */
  onSelectionChange?: (project: Project | null) => void;
  /** 从删除确认卡打开还在运行的对象。 */
  onOpenSession: (session: WorkspaceSession) => void;
  onOpenTask: (taskId: string) => void;
  onOpenTerminal: (terminalId: string) => void;
}

/** 删除与恢复的确认卡放在页面层：项目列表随结果或其他窗口变化时，卡片不随详情卸载。 */
type LifecycleCard =
  | { kind: 'delete'; project: Project; preview: ProjectDeletionPreview }
  | { kind: 'restore'; project: DeletedProject };

/**
 * 管理 · 设置 · 项目：项目列表 + 详情（名称、目录、默认约束），“新建项目…”在页头的主要操作位。
 *
 * 项目来自应用内共享的工作区列表（项目工作区带着项目），修改后以接口返回的工作区写回，
 * 工作区切换菜单、新建会话对话框与归档页随即看到新的名称与目录。
 * 当前目录影响普通项目会话后续文件调用；主目录调整只改变新会话的默认 cwd。
 */
export function ProjectsPage({ active, noticeHost, request = null, onSelectionChange, onOpenSession, onOpenTask, onOpenTerminal }: ProjectsPageProps) {
  const { workspaces, ensureLoaded } = useWorkspaces();
  const { sessions, ensureLoaded: ensureSessionsLoaded } = useWorkspaceSessions();
  const [loadError, setLoadError] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const deletedProjects = useDeletedProjects() ?? [];
  const stores = useWorkspaceStores();
  const applyLifecycle = useApplyProjectLifecycle();
  const [showDeleted, setShowDeleted] = useState(false);
  const [card, setCard] = useState<LifecycleCard | null>(null);
  const [notice, setNotice] = useState<LifecycleNotice | null>(null);
  const newButtonRef = useRef<HTMLButtonElement>(null);
  const { reportDirty, guard } = useDiscardGuard();

  const load = useCallback(async () => {
    setLoadError('');
    try {
      await Promise.all([ensureLoaded(), ensureSessionsLoaded()]);
    } catch (error) {
      setLoadError(errorText(error, '项目读取失败。'));
    }
  }, [ensureLoaded, ensureSessionsLoaded]);

  useEffect(() => {
    void load();
  }, [load]);

  const projects = projectsOf(workspaces);
  const selected = projects.find((project) => project.projectId === selectedId) ?? projects[0] ?? null;
  const viewingDeleted = showDeleted && deletedProjects.length > 0;
  // “项目设置”直达当前项目；从默认工作区进入时不指定项目，保留当前选择；有未保存的更改时先确认。
  useEffect(() => {
    if (!request) return;
    const { projectId, deleted = false } = request;
    if (deleted) void guard(() => setShowDeleted(true));
    else if (projectId && (showDeleted || projectId !== selected?.projectId)) void guard(() => { setShowDeleted(false); setSelectedId(projectId); });
  }, [request?.id]);

  // 列表未读完时没有选中；改名后以最新的项目报告（提示随之更新）。
  useEffect(() => {
    onSelectionChange?.(viewingDeleted ? null : selected);
  }, [selected, viewingDeleted, onSelectionChange]);

  const sessionCount = (projectId: string) =>
    sessions?.filter((session) => session.workspaceId === projectId && session.archivedAt === null).length ?? 0;

  /** 会话、任务与终端有现成的页面可去；其余类型只列名称与原因。 */
  function openBlocker(blocker: ProjectDeletionBlocker): (() => void) | null {
    const leave = (open: () => void) => () => { setCard(null); open(); };
    if (blocker.kind === 'task') return leave(() => onOpenTask(blocker.id));
    if (blocker.kind === 'terminal') return leave(() => onOpenTerminal(blocker.id));
    const session = blocker.kind === 'session' && sessions?.find((item) => item.sessionId === blocker.id && !item.archivedAt);
    return session ? leave(() => onOpenSession(session)) : null;
  }

  /** 结果未知时关闭卡片：重读列表，以服务端的实际状态为准。 */
  function closeCard(uncertain: boolean): void {
    setCard(null);
    if (!uncertain) return;
    for (const store of [stores.workspaces, stores.deletedProjects, stores.sessions]) store.refresh().catch(() => undefined);
  }

  const lifecycleCard = card?.kind === 'delete' ? (
    <DeleteProjectCard
      project={card.project}
      initialPreview={card.preview}
      openBlocker={openBlocker}
      onDeleted={(response) => {
        applyLifecycle('deleted', card.project);
        setNotice({ kind: 'deleted', project: card.project, response });
        setCard(null);
      }}
      onClose={closeCard}
    />
  ) : card && (
    <RestoreProjectCard
      project={card.project}
      onRestored={(response) => {
        applyLifecycle('restored', response.project);
        setNotice({ kind: 'restored', response });
        setSelectedId(response.project.projectId);
        setShowDeleted(false);
        setCard(null);
      }}
      onClose={closeCard}
    />
  );
  const deletedEntry = deletedProjects.length > 0 && (
    <button type="button" className="inline-link deleted-projects-entry" onClick={() => void guard(() => setShowDeleted(true))}>
      已删除项目（{deletedProjects.length}）
    </button>
  );

  const newProject = creating && (
    <NewProjectCard
      onCreated={(created) => {
        setCreating(false);
        setSelectedId(created.project.projectId);
      }}
      onCancel={() => setCreating(false)}
      fallbackFocus={() => newButtonRef.current}
    />
  );

  if (workspaces === null) {
    return (
      <div className="management-page-state" data-management-page="projects" aria-live="polite">
        {loadError ? (
          <>
            <AlertCircle aria-hidden="true" />
            <h2>项目读取失败</h2>
            <p>{loadError}</p>
            <button type="button" className="secondary-button" onClick={() => void load()}>
              <RefreshCw aria-hidden="true" />
              重试
            </button>
          </>
        ) : (
          <>
            <LoaderCircle className="spin loading-reveal" aria-hidden="true" />
            <p className="loading-reveal">正在读取项目</p>
          </>
        )}
      </div>
    );
  }

  const result = notice && <ProjectLifecycleNotice key={notice.response.commandId} notice={notice} onClose={() => setNotice(null)} />;
  return (
    <div className="projects-page" data-management-page="projects">
      {noticeHost ? createPortal(result, noticeHost) : result}
      {viewingDeleted ? (
        <DeletedProjectsView projects={deletedProjects} onBack={() => setShowDeleted(false)} onRestore={(project) => setCard({ kind: 'restore', project })} />
      ) : !selected ? (
        <div className="empty-state sessions-empty">
          <Folder aria-hidden="true" />
          <h2>还没有项目</h2>
          <p>项目给会话一个固定的目录，自动带一个同名工作区；不填目录时由 Multivac 托管。也可以对 Multivac 说“把 ~/code/notes 作为项目”。</p>
          <button type="button" ref={newButtonRef} className="primary-button" onClick={() => void guard(() => setCreating(true))}>
            <Plus aria-hidden="true" />
            新建项目…
          </button>
          {deletedEntry}
        </div>
      ) : (
        <div className="sessions-layout projects-layout">
          <div className="project-list-pane">
            {/* 栏顶即页面标题：名称与数量，右侧图标按钮新建。 */}
            <div className="pane-list-header">
              <h2>项目<span>{projects.length}</span></h2>
              <Tooltip content="新建项目">
                <button type="button" ref={newButtonRef} className="icon-button pane-list-add" aria-label="新建项目…" onClick={() => void guard(() => setCreating(true))}>
                  <Plus aria-hidden="true" />
                </button>
              </Tooltip>
            </div>
            <div className="session-list project-list" role="list" aria-label="项目列表">
              {projects.map((project) => {
                const current = project.projectId === selected.projectId;
                return (
                  <div key={project.projectId} role="listitem">
                    <button
                      type="button"
                      className={current ? 'selected' : ''}
                      aria-current={current ? 'true' : undefined}
                      data-project-id={project.projectId}
                      onClick={() => { if (!current) void guard(() => setSelectedId(project.projectId)); }}
                    >
                      <span className="pane-list-icon"><Folder aria-hidden="true" /></span>
                      {/* 一行说明只写主目录类型与会话数，完整路径放在悬停提示里。 */}
                      <span className="session-list-copy">
                        <strong>{project.name}</strong>
                        <small title={projectSummary(project)}>{project.directories[0]?.kind === 'mounted' ? '挂载目录' : '托管目录'} · {sessionCount(project.projectId)} 个会话</small>
                      </span>
                    </button>
                  </div>
                );
              })}
            </div>
            {deletedEntry}
          </div>

          {/* 按项目挂载详情：切换项目时改名、输入、忙碌、错误与“已保存”状态随之重置。 */}
          <ProjectDetail key={selected.projectId} project={selected} active={active} onDirtyChange={reportDirty}
            onDelete={(preview) => { setNotice(null); setCard({ kind: 'delete', project: selected, preview }); }} />
        </div>
      )}
      {newProject}
      {lifecycleCard}
    </div>
  );
}

/**
 * 列表行的目录摘要：主目录的类型与路径，多个目录时注明数量（与工作区切换菜单一致）。
 * short 时主目录路径按 ~ 简写，完整摘要放在悬停提示里。
 */
function projectSummary(project: Project, short = false): string {
  const summary = workspaceSummary({ workspaceId: project.projectId, name: project.name, project });
  const primary = project.directories[0]?.path;
  return short && primary ? summary.replace(primary, displayPath(primary)) : summary;
}

/** 详情中修改成功后显示“已保存”的几处：名称（标题旁）、目录（小节标题旁）、默认约束（保存按钮旁）。 */
type SavedPart = 'name' | 'directories' | 'constraints';

/**
 * 选中项目的详情：标题（原地改名）与工作目录，目录（挂载、卸载、主目录）与默认约束。
 * 各处的错误显示在出错的输入框或小节里，修改成功后在对应位置短暂显示“已保存”。
 */
function ProjectDetail({ project, active, onDirtyChange, onDelete }: {
  project: Project; active: boolean; onDirtyChange: (dirty: boolean) => void; onDelete: (preview: ProjectDeletionPreview) => void;
}) {
  const confirm = useConfirm();
  const { upsert } = useWorkspaces();
  const titleId = useId();
  const renameErrorId = useId();
  const directoryErrorId = useId();
  const constraintsNoteId = useId();
  const saved = useSavedFlash<SavedPart>();
  // 改名在标题处原地编辑：null 表示没在改名，否则是输入框里的草稿。
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameError, setRenameError] = useState('');
  const [mountPath, setMountPath] = useState('');
  const [directoryError, setDirectoryError] = useState('');
  const [constraints, setConstraints] = useState(project.defaultConstraints);
  const [constraintsError, setConstraintsError] = useState('');
  const [busy, setBusy] = useState(false);
  // 概览是目录、约束与权限等设置；资料是围绕项目整理的文件。
  const [tab, setTab] = useState<'overview' | 'resources'>('overview');
  const [resourceCount, setResourceCount] = useState<number | null>(null);
  const renameButtonRef = useRef<HTMLButtonElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const mountInputRef = useRef<HTMLInputElement>(null);
  const directoriesRef = useRef<HTMLUListElement>(null);
  const constraintsRef = useRef<HTMLTextAreaElement>(null);
  const permissionsRef = useRef<HTMLElement>(null);
  const pendingFocusRef = useRef<'rename' | { directory: string } | null>(null);
  const onlyOne = project.directories.length === 1;
  // 项目至少有一个目录，第一个是主目录：新建的会话在这里工作。
  const primaryDirectory = project.directories[0]!;

  // 等 React 提交目标按钮并解除禁用后再交还焦点，避免动画帧早于 DOM 更新。
  useLayoutEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending || busy) return;
    const target = pending === 'rename'
      ? renaming === null ? renameButtonRef.current : null
      : primaryDirectory.path === pending.directory
        ? directoriesRef.current?.querySelector<HTMLElement>(`[data-directory-path="${CSS.escape(pending.directory)}"] .icon-button`)
        : null;
    if (!target) return;
    pendingFocusRef.current = null;
    target.focus({ preventScroll: true });
  });

  /** 提交一次更新并写回共享的工作区列表；抛出的错误由调用方决定显示在哪里。 */
  async function save(input: UpdateProject): Promise<void> {
    const updated = await updateProject(project.projectId, input);
    upsert(updated.workspace);
  }

  /** 在详情里执行一次更新：进行中禁用操作，失败时把原因交给出错的那一处显示。 */
  async function run(input: UpdateProject, fallback: string, showError: (message: string) => void): Promise<boolean> {
    showError('');
    setBusy(true);
    try {
      await save(input);
      return true;
    } catch (cause) {
      showError(errorText(cause, fallback));
      return false;
    } finally {
      setBusy(false);
    }
  }

  function startRename(): void {
    setRenameError('');
    setRenaming(project.name);
  }

  /** 结束改名（保存或取消），焦点回到“改名”。 */
  function closeRename(): void {
    pendingFocusRef.current = 'rename';
    setRenaming(null);
    setRenameError('');
  }

  /** 改名只动项目名，同名工作区跟着改；重名等原因写在输入框下方，输入保留以便修改。 */
  async function submitRename(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (renaming === null || busy) return;
    const name = normalizeProjectName(renaming);
    if (!name) {
      setRenameError('项目名称不能为空。');
      renameInputRef.current?.focus();
      return;
    }
    if (name === project.name) {
      closeRename();
      return;
    }
    if (await run({ name }, '改名失败，请重试。', setRenameError)) {
      closeRename();
      saved.flash('name');
    } else {
      renameInputRef.current?.focus();
    }
  }

  /**
   * 挂载扩大了自动执行的范围：空路径与已在项目中的目录在输入框下直接说明，
   * 其余经确认卡确认，服务端校验不通过时原因留在卡上。
   */
  async function mount(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const problem = mountPathError(project, mountPath);
    if (problem) {
      setDirectoryError(problem);
      mountInputRef.current?.focus();
      return;
    }
    setDirectoryError('');
    const path = mountPath.trim();
    const mounted = await confirm({
      title: '挂载目录',
      description: `挂载到项目「${project.name}」，普通项目工作会话可直接读取、编辑和写入这个目录，无需重复授权。`,
      details: [<>{PROJECT_DIRECTORY_KINDS.mounted.label} <code>{path}</code></>, ...MOUNT_DIRECTORY_NOTES],
      icon: FolderPlus,
      confirmLabel: '挂载',
      action: () => save({ directories: directoryPaths(project, { mount: path }) }),
      fallbackFocus: () => mountInputRef.current,
    });
    if (mounted) {
      setMountPath('');
      saved.flash('directories');
    }
  }

  /** 卸载只解除项目与目录的关系，目录本身不删除；至少保留一个目录。 */
  async function unmount(path: string, primary: boolean): Promise<void> {
    setDirectoryError('');
    const unmounted = await confirm({
      title: '卸载目录',
      description: `从项目「${project.name}」中卸载，后续文件调用不再凭这条项目挂载记录放行。`,
      details: [<code key="path">{path}</code>, ...unmountDirectoryNotes(primary)],
      icon: FolderMinus,
      confirmLabel: '卸载',
      action: () => save({ directories: directoryPaths(project, { unmount: path }) }),
      fallbackFocus: () => mountInputRef.current,
    });
    if (unmounted) saved.flash('directories');
  }

  async function makePrimary(path: string): Promise<void> {
    if (await run({ directories: directoryPaths(project, { primary: path }) }, '设为主目录失败，请重试。', setDirectoryError)) {
      pendingFocusRef.current = { directory: path };
      saved.flash('directories');
    }
  }

  // 与上次保存的值（去掉首尾空白后）不同才算改动；“还原”与“保存”只在有改动时可用。
  const constraintsChanged = constraints.trim() !== project.defaultConstraints;
  // 默认约束与改名草稿切换项目后会丢失，报告给页面拦截。
  useReportDirty(constraintsChanged || (renaming !== null && normalizeProjectName(renaming) !== project.name), onDirtyChange);
  // 默认约束被别处（其他窗口、Multivac）改动时：输入框没有改过就跟着更新，正在编辑的内容原样保留。
  const syncedConstraintsRef = useRef(project.defaultConstraints);
  useEffect(() => {
    const previous = syncedConstraintsRef.current;
    syncedConstraintsRef.current = project.defaultConstraints;
    setConstraints((current) => current.trim() === previous ? project.defaultConstraints : current);
  }, [project.defaultConstraints]);

  async function saveConstraints(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!constraintsChanged || busy) return;
    if (await run({ defaultConstraints: constraints }, '默认约束保存失败，请重试。', setConstraintsError)) {
      setConstraints(constraints.trim());
      saved.flash('constraints');
    }
  }

  /** 还原到上次保存的值；按钮随之不可用，焦点回到输入框。 */
  function revertConstraints(): void {
    setConstraints(project.defaultConstraints);
    setConstraintsError('');
    constraintsRef.current?.focus();
  }

  return (
    <section className="session-detail project-detail" aria-labelledby={titleId}>
      <div className="project-detail-head">
        {renaming === null ? (
          <div className="project-title">
            <h2 id={titleId}>{project.name}</h2>
            <button type="button" ref={renameButtonRef} className="inline-link" disabled={busy} onClick={startRename}>
              <Pencil aria-hidden="true" />
              改名
            </button>
            <SavedMark saved={saved} target="name" />
          </div>
        ) : (
          <form className="project-rename" onSubmit={(event) => void submitRename(event)}>
            <input
              ref={renameInputRef}
              id={titleId}
              aria-label="项目名称"
              aria-invalid={renameError ? true : undefined}
              aria-describedby={renameError ? renameErrorId : undefined}
              value={renaming}
              maxLength={PROJECT_NAME_MAX_LENGTH}
              autoFocus
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => {
                setRenaming(event.target.value);
                setRenameError('');
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Escape') return;
                event.preventDefault();
                event.stopPropagation();
                closeRename();
              }}
            />
            <button type="submit" className="primary-button compact" disabled={busy}>保存</button>
            <button type="button" className="secondary-button compact" onClick={closeRename}>取消</button>
          </form>
        )}
        {renameError && <p id={renameErrorId} className="form-error" role="alert">{renameError}</p>}
        {/* 原页头说明中“项目中的会话在项目目录里工作”放在这里，与工作目录一起交代。 */}
        <p className="project-title-note">同名工作区随项目改名，普通项目工作会话可访问当前已确认的全部项目目录。</p>
        <p className="project-working-directory">
          {/* 完整路径只在下方目录卡片中给出，这里用目录名指明主目录。 */}
          新会话默认工作目录：{PROJECT_DIRECTORY_KINDS[primaryDirectory.kind].label} <code title={primaryDirectory.path}>{directoryName(primaryDirectory.path)}</code>
        </p>
      </div>

      <div className="segmented project-detail-tabs" role="tablist" aria-label="项目详情">
        <button type="button" role="tab" aria-selected={tab === 'overview'} className={tab === 'overview' ? 'active' : undefined} onClick={() => setTab('overview')}>概览</button>
        <button type="button" role="tab" aria-selected={tab === 'resources'} className={tab === 'resources' ? 'active' : undefined} onClick={() => setTab('resources')}>
          资料{resourceCount ? <span>{resourceCount}</span> : null}
        </button>
      </div>

      <div hidden={tab !== 'resources'}>
        <ProjectResources project={project} active={active && tab === 'resources'} onCount={setResourceCount} />
      </div>

      <div hidden={tab !== 'overview'}>
        <section className="detail-section" aria-labelledby={`${titleId}-directories`}>
          <div className="section-title">
            <h3 id={`${titleId}-directories`}>目录</h3>
            <SavedMark saved={saved} target="directories" />
          </div>
          <p className="section-hint">第一个是主目录，项目中新建的会话在主目录中工作。{DIRECTORY_CHANGE_NOTE}</p>
          <ul ref={directoriesRef} className="project-directories" aria-label="项目目录">
            {project.directories.map((directory, index) => {
              const kind = PROJECT_DIRECTORY_KINDS[directory.kind];
              const primary = index === 0;
              return (
                <li key={directory.path} data-directory-path={directory.path}>
                  <Folder aria-hidden="true" />
                  <span className="directory-rule">
                    <span>
                      <strong>{kind.label}</strong>
                      {primary && <em className="project-directory-primary">主目录</em>}
                    </span>
                    <code>{directory.path}</code>
                    <small>{kind.rule}</small>
                  </span>
                  <span className="project-directory-actions">
                    {!primary && (
                      <button
                        type="button"
                        className="secondary-button compact"
                        disabled={busy}
                        onClick={() => void makePrimary(directory.path)}
                      >
                        设为主目录
                      </button>
                    )}
                    <Tooltip content={onlyOne ? '项目至少保留一个目录' : `卸载 ${directory.path}`}>
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={`卸载 ${directory.path}`}
                        disabled={busy || onlyOne}
                        onClick={() => void unmount(directory.path, primary)}
                      >
                        <X aria-hidden="true" />
                      </button>
                    </Tooltip>
                  </span>
                </li>
              );
            })}
          </ul>
          {onlyOne && <p className="section-hint">项目至少保留一个目录；要换目录，先挂载新目录再卸载这个。</p>}
          <form className="mount-directory-form" onSubmit={(event) => void mount(event)}>
            <input
              ref={mountInputRef}
              aria-label="要挂载的目录"
              aria-invalid={directoryError ? true : undefined}
              aria-describedby={directoryError ? directoryErrorId : undefined}
              value={mountPath}
              placeholder="输入已有目录的路径，如 ~/code/docs"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              onChange={(event) => {
                setMountPath(event.target.value);
                setDirectoryError('');
              }}
            />
            {/* 没填路径时无从挂载；已在项目中的目录仍在输入框下方说明原因。 */}
            <button type="submit" className="secondary-button" disabled={busy || !mountPath.trim()}>
              <Plus aria-hidden="true" />
              挂载
            </button>
          </form>
          {directoryError && <p id={directoryErrorId} className="form-error" role="alert">{directoryError}</p>}
        </section>

        <section className="detail-section" aria-labelledby={`${titleId}-constraints`}>
          <div className="section-title">
            <h3 id={`${titleId}-constraints`}>默认约束</h3>
          </div>
          <form className="project-constraints-form" onSubmit={(event) => void saveConstraints(event)}>
            <div className="project-constraints-field">
              <textarea
                ref={constraintsRef}
                aria-label="默认约束"
                aria-describedby={constraintsNoteId}
                value={constraints}
                maxLength={PROJECT_DEFAULT_CONSTRAINTS_MAX_LENGTH}
                rows={2}
                placeholder="例如：只修改 docs/ 下的文件；提交前先运行测试。"
                onChange={(event) => {
                  setConstraints(event.target.value);
                  setConstraintsError('');
                }}
              />
              {/* 如实说明：默认约束只在任务执行时随执行约定带入，普通会话暂不带入。 */}
              <small id={constraintsNoteId}>项目内任务长期遵守的约定。启动任务时随执行约定带入执行会话，普通会话暂不带入。</small>
              {constraintsError && <p className="form-error" role="alert">{constraintsError}</p>}
            </div>
            <div className="project-constraints-actions">
              <SavedMark saved={saved} target="constraints" />
              <button type="button" className="secondary-button" disabled={busy || !constraintsChanged} onClick={revertConstraints}>
                还原
              </button>
              <button type="submit" className="primary-button" disabled={busy || !constraintsChanged}>
                保存
              </button>
            </div>
          </form>
        </section>

        <ProjectSkillsScope projectId={project.projectId} active={active} />
        <McpScope kind="project" id={project.projectId} active={active} />
        {/* 文件授权与 MCP 规则分别记录，服务偏好不能扩大文件权限。 */}
        <section
          className="detail-section"
          aria-labelledby={`${titleId}-permissions`}
          ref={permissionsRef}
          tabIndex={-1}
        >
          <div className="section-title">
            <h3 id={`${titleId}-permissions`}>权限</h3>
          </div>
          <h4>已记住的授权</h4>
          <GrantList
            owner={{ projectId: project.projectId }}
            visible={active}
            label="已记住的授权"
            empty="本项目还没有记住的授权。在授权卡上选“本项目内始终允许”后会出现在这里，可以随时撤销。"
            fallbackFocus={() => permissionsRef.current}
          />
        </section>
        <DeleteProjectSection project={project} onPreview={onDelete} />
      </div>
    </section>
  );
}
