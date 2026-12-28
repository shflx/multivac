import { useEffect, useId, useRef, useState, useSyncExternalStore, type DragEvent, type ReactNode } from 'react';
import {
  Check,
  CircleAlert,
  Download,
  FileArchive,
  FileText,
  FolderOpen,
  FolderSearch,
  FolderKanban,
  Info,
  Layers,
  LoaderCircle,
  MoreHorizontal,
  MousePointerClick,
  Pencil,
  Plus,
  Power,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { TaskFilter } from '../tasks/task-filter.js';
import { InfoTip } from '../../components/info-tip.js';
import { Tooltip } from '../../components/tooltip.js';
import { DetailTabPanel, DetailTabs } from '../../components/detail-tabs.js';
import {
  SKILL_DRAFT_SOURCE_PREFIX,
  SKILL_EDIT_SOURCE_PREFIX,
  SKILL_INSTALL_SOURCE_PREFIX,
  SKILL_UPLOAD_SOURCE_PREFIX,
  isPackagedSkillSource,
  type SkillEdit,
  type SkillImport,
  type SkillManifest,
  type SkillPreview,
  type SkillRecord,
  type SkillUpload,
  type SkillUseView,
  type Workspace,
} from '@multivac/contracts';
import { newCommandId } from '../../data/command-id.js';
import { ConfirmCard, useConfirm } from '../../components/confirm-card.js';
import { listWorkspaces } from '../../data/workspace-api.js';
import { useWorkbenchEvents } from '../workbench/workbench-sync-provider.js';
import { skillApi, skillsStore } from './skills-store.js';
import { readSkillDirectoryPick, readSkillDroppedDirectory, readSkillZipPick, type SkillUploadPick } from './skill-upload.js';
import './skills.css';

interface Props {
  active: boolean;
  onDirtyChange: (dirty: boolean) => void;
  onBusyChange: (busy: boolean) => void;
  discardSignal: number;
  /** 从使用记录打开对应会话；未提供时只展示会话名称。 */
  onOpenSession?: (sessionId: string) => void;
  /** 左栏顶部的能力类型切换器。 */
  railHeader?: ReactNode;
}

interface SkillDetailData {
  record: SkillRecord;
  manifest: SkillManifest;
  body: string;
  uses?: SkillUseView[];
}

interface SkillCandidate {
  source: string;
  name: string;
  description: string;
  error: string | null;
  diagnostics: string[];
}

const isDraft = (record: SkillRecord) => record.source.startsWith(SKILL_DRAFT_SOURCE_PREFIX);

/** 来源的展示文字：对话草案、上传包与页面编辑没有本机路径，只显示来历。 */
function sourceLabel(source: string): string {
  if (source.startsWith(SKILL_DRAFT_SOURCE_PREFIX)) return '用户确认的对话草案';
  if (source.startsWith(SKILL_EDIT_SOURCE_PREFIX)) return '页面编辑';
  if (source.startsWith(SKILL_INSTALL_SOURCE_PREFIX)) return `对话安装 · ${source.slice(SKILL_INSTALL_SOURCE_PREFIX.length)}`;
  if (source.startsWith(SKILL_UPLOAD_SOURCE_PREFIX)) return `本地上传 · ${source.slice(SKILL_UPLOAD_SOURCE_PREFIX.length)}`;
  return source;
}

function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN', { hour12: false });
}

/** 详情中默认展示的使用记录条数，更多的按需展开。 */
const RECENT_USES_LIMIT = 10;

/** 使用记录的时间：一周内用相对时间，更早的显示日期。 */
function formatUseTime(value: string, now = Date.now()): string {
  const at = Date.parse(value);
  if (Number.isNaN(at)) return value;
  const minutes = Math.floor(Math.max(0, now - at) / 60000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} 小时前`;
  if (minutes < 7 * 24 * 60) return `${Math.floor(minutes / 60 / 24)} 天前`;
  return new Date(at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}

/** 一次使用的来由：用户在对话中手动选择，或模型按需读取正文、资源。 */
function useAction(use: SkillUseView): { icon: typeof Layers; label: string } {
  if (use.toolCallId.startsWith('explicit:')) return { icon: MousePointerClick, label: '在对话中选择' };
  return use.kind === 'resource' ? { icon: FileText, label: '模型读取资源' } : { icon: Sparkles, label: '模型按需加载' };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function declaredTools(manifest: SkillManifest): string {
  if (manifest.dependencies.source === 'unknown') return '未声明（不代表不需要工具）';
  return manifest.dependencies.tools.join('、') || '声明无工具依赖';
}

/**
 * 管理 · 设置 · 能力：列表 + 详情，“导入 Skill”在页头。
 * 右侧在导入面板与 Skill 详情之间切换；没有 Skill 时直接显示导入面板。
 */
export function SkillsPage({ active, onDirtyChange, onBusyChange, discardSignal, onOpenSession, railHeader }: Props) {
  const state = useSyncExternalStore(skillsStore.subscribe, skillsStore.snapshot),
    confirm = useConfirm();
  const [selected, setSelected] = useState<string | null>(null),
    [detail, setDetail] = useState<SkillDetailData | null>(null),
    [importing, setImporting] = useState(false);
  const [source, setSource] = useState(''),
    [displayName, setDisplayName] = useState(''),
    [projectId, setProjectId] = useState(''),
    [projects, setProjects] = useState<Workspace[]>([]),
    [editing, setEditing] = useState<SkillRecord | null>(null),
    [upload, setUpload] = useState<SkillUploadPick | null>(null);
  const [preview, setPreview] = useState<SkillPreview | null>(null),
    [commandId, setCommandId] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const [candidateSource, setCandidateSource] = useState(''),
    [candidates, setCandidates] = useState<SkillCandidate[]>([]);
  const [inlineDraft, setInlineDraft] = useState<{
    skillId: string;
    revision: number;
    displayName: string;
    body: string;
    initialBody: string;
    commandId: string;
  } | null>(null);
  const projectOptions = projects.filter((w) => w.project);
  const empty = state.loaded && state.records.length === 0;
  const showImport = importing || empty;
  const inlineChanged = !!inlineDraft && inlineDraft.body !== inlineDraft.initialBody;

  const reset = () => {
    setCandidateSource('');
    setCandidates([]);
    setSource('');
    setUpload(null);
    setDisplayName('');
    setProjectId('');
    setEditing(null);
    setPreview(null);
    setError('');
  };
  useEffect(() => {
    reset();
    setInlineDraft(null);
    setImporting(false);
  }, [discardSignal]);
  useEffect(() => {
    onDirtyChange(!!source || !!upload || !!preview || !!displayName || !!candidateSource || inlineChanged);
  }, [source, upload, preview, displayName, candidateSource, inlineChanged, onDirtyChange]);
  useEffect(() => {
    onBusyChange(busy);
  }, [busy, onBusyChange]);
  useEffect(() => {
    if (active) {
      void skillsStore.refresh();
      void listWorkspaces()
        .then(setProjects)
        .catch((e) => setError(e.message));
    }
  }, [active]);
  useWorkbenchEvents((e) => {
    if (e.type === 'skill.changed' || e.type === 'workbench.connected') void skillsStore.refresh();
  });

  // 未选中或所选已被移除时，默认展示第一个 Skill，右侧不留空白。
  useEffect(() => {
    if (!state.loaded) return;
    if (!selected || !state.records.some((r) => r.skillId === selected)) setSelected(state.records[0]?.skillId ?? null);
  }, [state.loaded, state.records, selected]);
  useEffect(() => {
    let current = true;
    setDetail(null);
    if (selected)
      void skillApi<SkillDetailData>('/' + encodeURIComponent(selected))
        .then((d) => {
          if (current) setDetail(d);
        })
        .catch((e) => {
          if (current) setError(e.message);
        });
    return () => {
      current = false;
    };
  }, [selected, state.records]);
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function select(skillId: string) {
    if (!importing && selected === skillId) return;
    if (importing && (source || upload || displayName || candidateSource)) {
      if (!(await confirm({ title: '放弃正在进行的导入？', confirmLabel: '放弃', tone: 'danger' }))) return;
      reset();
    }
    if (inlineChanged) {
      if (!(await confirm({ title: '放弃未保存的 Skill 编辑？', confirmLabel: '放弃', tone: 'danger' }))) return;
    }
    setInlineDraft(null);
    setImporting(false);
    setSelected(skillId);
  }

  async function startImport(record?: SkillRecord) {
    if (inlineChanged) {
      if (!(await confirm({ title: '放弃未保存的 Skill 编辑？', confirmLabel: '放弃', tone: 'danger' }))) return;
    }
    setInlineDraft(null);
    reset();
    if (record) {
      setEditing(record);
      if (!isPackagedSkillSource(record.source)) setSource(record.source);
      setDisplayName(record.displayName);
      setProjectId(record.projectId ?? '');
    }
    setImporting(true);
    requestAnimationFrame(() => document.getElementById('skill-source')?.focus());
  }

  function startInlineEdit(target: SkillDetailData) {
    setError('');
    setInlineDraft({
      skillId: target.record.skillId,
      revision: target.record.revision,
      displayName: target.record.displayName,
      body: target.body,
      initialBody: target.body,
      commandId: newCommandId(),
    });
    requestAnimationFrame(() => document.getElementById('skill-body-editor')?.focus());
  }

  async function cancelInlineEdit() {
    if (inlineChanged) {
      if (!(await confirm({ title: '放弃未保存的 Skill 编辑？', confirmLabel: '放弃', tone: 'danger' }))) return;
    }
    setError('');
    setInlineDraft(null);
  }

  async function saveInlineEdit() {
    if (!inlineDraft || !inlineChanged) return;
    await run(async () => {
      const updated = await skillApi<SkillRecord>('/edit', {
        commandId: inlineDraft.commandId,
        skillId: inlineDraft.skillId,
        revision: inlineDraft.revision,
        displayName: inlineDraft.displayName,
        body: inlineDraft.body,
      } satisfies SkillEdit);
      setInlineDraft(null);
      setSelected(updated.skillId);
      await skillsStore.refresh();
    });
  }

  function cancelImport() {
    reset();
    setImporting(false);
  }

  /** 已选择上传包时提交包内容，否则按服务端本机目录预览。 */
  async function previewImport() {
    const common = {
      displayName,
      projectId: projectId || null,
      ...(editing ? { skillId: editing.skillId, revision: editing.revision } : {}),
    };
    await run(async () => {
      const result = upload
        ? await skillApi<SkillPreview>('/preview-upload', { ...common, label: upload.label, content: upload.content } satisfies SkillUpload)
        : await skillApi<SkillPreview>('/preview', { ...common, source } satisfies SkillImport);
      setPreview(result);
      setCommandId(newCommandId());
    });
  }

  /** 读取浏览器选择的目录或 zip 包；读取期间禁用表单，失败原因显示在页面顶部。 */
  function pickUpload(read: () => Promise<SkillUploadPick>) {
    void run(async () => {
      const pick = await read();
      setSource('');
      setUpload(pick);
    });
  }

  async function changeState(record: SkillRecord, action: 'enable' | 'disable' | 'remove') {
    const commandId = newCommandId();
    await confirm({
      title: `${action === 'remove' ? '移除' : action === 'disable' ? '停用' : '启用'}「${record.displayName}」？`,
      description: '只影响后续发现和加载，已进入历史的内容仍保留。源文件不会删除。',
      tone: action === 'remove' ? 'danger' : 'default',
      confirmLabel: '确认',
      action: async () => {
        await skillApi('/state', { commandId, skillId: record.skillId, revision: record.revision, action });
        await skillsStore.refresh();
        if (action === 'remove') setSelected(null);
      },
    });
  }

  if (!state.loaded) {
    return (
      <div className="management-page-state" data-management-page="skills" aria-live="polite">
        <LoaderCircle className="spin loading-reveal" aria-hidden="true" />
        <p role="status" className="loading-reveal">正在读取 Skill</p>
      </div>
    );
  }

  return (
    <section className="projects-page skills-page" data-management-page="skills" aria-label="Skill 管理">
      {(error || state.error) && !preview && (
        <p className="skills-alert" role="alert">
          <CircleAlert aria-hidden="true" />
          {error || state.error}
        </p>
      )}
      <div className="sessions-layout projects-layout skills-layout">
        <div className="project-list-pane">
          {railHeader}
          <button type="button" className={`mcp-list-add${showImport ? ' active' : ''}`} disabled={busy || showImport} onClick={() => void startImport()}>
            <Plus aria-hidden="true" />
            <span>导入 Skill</span>
          </button>
          {empty ? (
            <div className="skills-list-empty">
              <Layers aria-hidden="true" />
              <p>还没有 Skill。选择包含 SKILL.md 的目录，预览后确认导入。</p>
            </div>
          ) : (
            <div className="session-list project-list" role="list" aria-label="已登记 Skill">
              {state.records.map((r) => {
                const current = !showImport && r.skillId === selected;
                return (
                  <div key={r.skillId} role="listitem">
                    <button
                      type="button"
                      className={`${current ? 'selected' : ''} ${r.enabled ? '' : 'disabled-skill'}`}
                      aria-current={current ? 'true' : undefined}
                      onClick={() => void select(r.skillId)}
                    >
                      <span className="skill-list-icon">
                        <Layers aria-hidden="true" />
                      </span>
                      <span className="session-list-copy">
                        <strong>{r.displayName}</strong>
                        <small title={r.description}>{r.description}</small>
                        {/* 列表只标记例外：项目专属与已停用；全局为默认，不重复标注。 */}
                        {(r.projectId || !r.enabled) && (
                          <span className="skill-tags">
                            {r.projectId && <span className="skill-tag">项目专属</span>}
                            {!r.enabled && <span className="skill-tag muted">已停用</span>}
                          </span>
                        )}
                      </span>
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {showImport ? (
          <SkillImportPanel
            editing={editing}
            busy={busy}
            cancellable={!empty}
            source={source}
            upload={upload}
            displayName={displayName}
            projectId={projectId}
            projects={projectOptions}
            candidateSource={candidateSource}
            candidates={candidates}
            onSource={(value) => {
              setSource(value);
              if (value) setUpload(null);
            }}
            onPickDirectory={(files) => pickUpload(() => readSkillDirectoryPick(files))}
            onPickZip={(file) => pickUpload(() => readSkillZipPick(file))}
            onDropDirectory={(entry) => pickUpload(() => readSkillDroppedDirectory(entry))}
            onClearUpload={() => setUpload(null)}
            onDisplayName={setDisplayName}
            onProjectId={setProjectId}
            onCandidateSource={setCandidateSource}
            onListCandidates={() =>
              void run(async () => setCandidates(await skillApi('/candidates', { source: candidateSource })))
            }
            onPickCandidate={(candidate) => {
              setEditing(null);
              setUpload(null);
              setSource(candidate.source);
              setDisplayName('');
              requestAnimationFrame(() => document.getElementById('skill-source')?.focus());
            }}
            onPreview={() => void previewImport()}
            onCancel={cancelImport}
          />
        ) : !detail ? (
          <div className="management-page-state skills-detail-state" aria-live="polite">
            <LoaderCircle className="spin" aria-hidden="true" />
            <p role="status" className="loading-reveal">正在读取详情…</p>
          </div>
        ) : (
          <SkillDetail
            key={detail.record.skillId}
            detail={detail}
            busy={busy}
            inlineDraft={inlineDraft?.skillId === detail.record.skillId ? inlineDraft : null}
            inlineChanged={inlineDraft?.skillId === detail.record.skillId && inlineChanged}
            onStartEdit={() => startInlineEdit(detail)}
            onChangeBody={(body) =>
              setInlineDraft((current) =>
                current ? { ...current, body, commandId: newCommandId() } : current,
              )
            }
            onCancelEdit={() => void cancelInlineEdit()}
            onSaveEdit={() => void saveInlineEdit()}
            onUpdate={() => void startImport(detail.record)}
            onState={(action) => void changeState(detail.record, action)}
            {...(onOpenSession ? { onOpenSession } : {})}
          />
        )}
      </div>

      {preview && (
        <ConfirmCard
          title={editing ? '确认更新 Skill' : '确认导入 Skill'}
          description={`${preview.manifest.name} · ${preview.input.projectId ? '项目专属' : '全局可发现'}`}
          confirmLabel="确认登记"
          busy={busy}
          error={error}
          onCancel={() => setPreview(null)}
          onConfirm={() =>
            void run(async () => {
              const record = await skillApi<SkillRecord>('/confirm', {
                commandId,
                previewId: preview.previewId,
              });
              reset();
              setImporting(false);
              setSelected(record.skillId);
              await skillsStore.refresh();
            })
          }
        >
          <dl className="skills-preview-facts">
            <dt>来源</dt>
            <dd>{sourceLabel(preview.input.source)}</dd>
            <dt>描述</dt>
            <dd>{preview.manifest.description}</dd>
            <dt>变更文件</dt>
            <dd>{preview.changes.join('、') || '无内容变化'}</dd>
            <dt>工具依赖</dt>
            <dd>{declaredTools(preview.manifest)}；不授予工具权限。</dd>
          </dl>
          <details className="skills-preview-details">
            <summary>检查正文与诊断</summary>
            <pre className="skills-preview">{preview.body}</pre>
            {preview.manifest.diagnostics.map((d) => (
              <p key={d} className="skills-diagnostic">
                {d}
              </p>
            ))}
          </details>
        </ConfirmCard>
      )}
    </section>
  );
}

/** 导入面板：优先从浏览器选择目录或 zip 包；也可填写服务端本机目录，或从 Claude Code / Codex 目录批量查找。 */
function SkillImportPanel(props: {
  editing: SkillRecord | null;
  busy: boolean;
  cancellable: boolean;
  source: string;
  upload: SkillUploadPick | null;
  displayName: string;
  projectId: string;
  projects: Workspace[];
  candidateSource: string;
  candidates: SkillCandidate[];
  onSource: (value: string) => void;
  onPickDirectory: (files: FileList) => void;
  onPickZip: (file: File) => void;
  onDropDirectory: (entry: FileSystemDirectoryEntry) => void;
  onClearUpload: () => void;
  onDisplayName: (value: string) => void;
  onProjectId: (value: string) => void;
  onCandidateSource: (value: string) => void;
  onListCandidates: () => void;
  onPickCandidate: (candidate: SkillCandidate) => void;
  onPreview: () => void;
  onCancel: () => void;
}) {
  const titleId = useId();
  const { editing, busy, upload } = props;
  const directoryInput = useRef<HTMLInputElement>(null),
    zipInput = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  /** 拖入文件夹或 zip 包；拖入文件夹不会触发浏览器自带的上传确认。 */
  function drop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragging(false);
    if (busy) return;
    const entry = event.dataTransfer.items[0]?.webkitGetAsEntry();
    if (entry?.isDirectory) props.onDropDirectory(entry as FileSystemDirectoryEntry);
    else if (event.dataTransfer.files[0]) props.onPickZip(event.dataTransfer.files[0]);
  }

  return (
    <section className="session-detail project-detail skills-detail-pane" aria-labelledby={titleId}>
      <div className="project-detail-head">
        <div className="project-title">
          <span className="skill-heading-icon">
            {editing ? <Upload aria-hidden="true" /> : <Plus aria-hidden="true" />}
          </span>
          <h2 id={titleId}>{editing ? `更新「${editing.displayName}」` : '导入 Skill'}</h2>
        </div>
        <p className="project-title-note">
          选择包含 SKILL.md 的目录或 zip 包，预览正文与依赖后确认登记。登记不会授予任何工具权限。
        </p>
      </div>

      <form
        className="skills-card skills-import"
        onSubmit={(e) => {
          e.preventDefault();
          props.onPreview();
        }}
      >
        <div
          className={`skills-dropzone ${dragging ? 'dragging' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={drop}
        >
          {upload ? (
            <div className="skills-upload-chip">
              {upload.content.kind === 'zip' ? <FileArchive aria-hidden="true" /> : <FolderOpen aria-hidden="true" />}
              <span>
                <strong>{upload.label}</strong>
                <small>
                  {upload.content.kind === 'zip' ? 'zip 包' : `${upload.fileCount} 个文件`} · {formatBytes(upload.bytes)}
                  {upload.ignored > 0 && ` · 已忽略 ${upload.ignored} 项隐藏内容`}
                </small>
              </span>
              <Tooltip content="移除所选包">
                <button type="button" className="icon-button" aria-label="移除所选包" disabled={busy} onClick={props.onClearUpload}>
                  <X aria-hidden="true" />
                </button>
              </Tooltip>
            </div>
          ) : (
            <>
              <p>把 Skill 文件夹或 zip 包拖到这里</p>
              <small>也可以点击下方按钮选择；按钮选择文件夹时，浏览器会先询问是否上传</small>
            </>
          )}
          <div className="skills-pick-actions">
            <button type="button" className="secondary-button" disabled={busy} onClick={() => directoryInput.current?.click()}>
              <FolderOpen aria-hidden="true" />
              选择文件夹
            </button>
            <button type="button" className="secondary-button" disabled={busy} onClick={() => zipInput.current?.click()}>
              <FileArchive aria-hidden="true" />
              选择 zip 包
            </button>
          </div>
          {/* webkitdirectory 不在 React 的类型里，通过 ref 回调设置。 */}
          <input
            ref={(el) => {
              directoryInput.current = el;
              el?.setAttribute('webkitdirectory', '');
            }}
            type="file"
            hidden
            onChange={(e) => {
              if (e.target.files?.length) props.onPickDirectory(e.target.files);
              e.target.value = '';
            }}
          />
          <input
            ref={zipInput}
            type="file"
            accept=".zip,application/zip"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) props.onPickZip(file);
              e.target.value = '';
            }}
          />
        </div>
        <label className="skills-field">
          <span>或填写本地包目录</span>
          <input
            id="skill-source"
            aria-label="本地包目录"
            value={props.source}
            onChange={(e) => props.onSource(e.target.value)}
            placeholder="服务端本机的绝对目录路径，如 /Users/me/skills/review-notes"
            disabled={busy}
          />
        </label>
        <div className="skills-fields">
          <label className="skills-field">
            <span>显示名称（可选）</span>
            <input
              value={props.displayName}
              onChange={(e) => props.onDisplayName(e.target.value)}
              maxLength={128}
              placeholder="默认使用 SKILL.md 中的名称"
              disabled={busy}
            />
          </label>
          <div className="skills-field">
            <span>发现范围</span>
            <TaskFilter label="发现范围" name="发现范围" icon={FolderKanban} appearance="field" className="compact-select" portal
              value={props.projectId} disabled={busy || !!editing}
              options={[{ id: '', label: '全局' }, ...props.projects.map((w) => ({ id: w.project!.projectId, label: w.project!.name }))]}
              onChange={props.onProjectId} />
          </div>
        </div>
        <div className="project-constraints-actions">
          {props.cancellable && (
            <button type="button" className="secondary-button" disabled={busy} onClick={props.onCancel}>
              取消
            </button>
          )}
          <button type="submit" className="primary-button" disabled={(!props.source.trim() && !upload) || busy}>
            预览{editing ? '更新' : '导入'}
          </button>
        </div>
      </form>

      {!editing && (
        <details className="skills-card skills-candidates">
          <summary>从 Claude Code / Codex 来源导入</summary>
          <p className="section-hint">
            输入明确选择的 skills 父目录。只检查直接子目录中的标准包；宿主扩展仅保留，不保证跨宿主执行语义。
          </p>
          <div className="skills-inline-field">
            <label className="skills-field">
              <span>来源目录</span>
              <input
                value={props.candidateSource}
                onChange={(e) => props.onCandidateSource(e.target.value)}
                placeholder="如 ~/.claude/skills"
              />
            </label>
            <button
              type="button"
              className="secondary-button"
              disabled={busy || !props.candidateSource.trim()}
              onClick={props.onListCandidates}
            >
              <FolderSearch aria-hidden="true" />
              列出候选
            </button>
          </div>
          {props.candidates.length > 0 && (
            <ul className="skills-candidate-list">
              {props.candidates.map((c) => (
                <li key={c.source} className={c.error ? 'invalid' : ''}>
                  <span>
                    <strong>{c.name}</strong>
                    <small>{c.error ?? c.description}</small>
                  </span>
                  <button
                    type="button"
                    className="secondary-button compact"
                    disabled={!!c.error || busy}
                    onClick={() => props.onPickCandidate(c)}
                  >
                    选择并预览
                  </button>
                </li>
              ))}
            </ul>
          )}
        </details>
      )}
    </section>
  );
}

/** 本机目录来源只显示目录名，完整路径放在提示中；来源后缀与标题同名时不重复拼接。 */
function shortSourceLabel(source: string, displayName?: string): { text: string; title?: string } {
  if (isPackagedSkillSource(source)) {
    const label = sourceLabel(source);
    if (displayName && label.endsWith(` · ${displayName}`)) {
      return { text: label.slice(0, -(displayName.length + 3)), title: label };
    }
    return { text: label };
  }
  const folder = source.split('/').filter(Boolean).at(-1) ?? source;
  return { text: displayName && folder === displayName ? '本机目录' : `本机目录 · ${folder}`, title: source };
}

/**
 * Skill 详情：标题区集中名称、来历、使用次数与常用操作；下方按页签分为正文、文件与使用记录。
 * 项目可见性归属到项目详情页；导出、停用、移除等低频操作收进“更多”菜单。
 */
function SkillDetail(props: {
  detail: SkillDetailData;
  busy: boolean;
  inlineDraft: { body: string } | null;
  inlineChanged: boolean;
  onStartEdit: () => void;
  onChangeBody: (body: string) => void;
  onCancelEdit: () => void;
  onSaveEdit: () => void;
  onUpdate: () => void;
  onState: (action: 'enable' | 'disable' | 'remove') => void;
  onOpenSession?: (sessionId: string) => void;
}) {
  const titleId = useId();
  const { detail, busy, inlineDraft, inlineChanged } = props;
  const { record, manifest } = detail;
  const uses = detail.uses ?? [];
  const [tab, setTab] = useState<'body' | 'files' | 'uses'>('body');
  const shownUses = uses.slice(0, RECENT_USES_LIMIT);
  const source = shortSourceLabel(record.source, record.displayName);

  return (
    <section className="session-detail project-detail skills-detail-pane skills-detail" aria-labelledby={titleId}>
      <div className="project-detail-head skills-head">
        <div className="project-title">
          <span className="skill-heading-icon">
            <Layers aria-hidden="true" />
          </span>
          <h2 id={titleId}>{record.displayName}</h2>
          <InfoTip label="Skill 元信息" trigger={`v${record.revision}`} triggerClassName="skills-version-badge">
            <dl className="skills-meta-list">
              {record.name !== record.displayName && <div><dt>规范名称</dt><dd><code>{record.name}</code></dd></div>}
              <div><dt>来源</dt><dd {...(source.title ? { title: source.title } : {})}>{source.text}</dd></div>
              <div><dt>更新时间</dt><dd title={formatTime(record.updatedAt)}>{formatUseTime(record.updatedAt)}</dd></div>
              <div><dt>版本</dt><dd><code>{record.version.slice(0, 12)}</code></dd></div>
            </dl>
          </InfoTip>
          {/* 只标记例外：项目专属与已停用；全局为默认。 */}
          {record.projectId && <span className="skill-tag">项目专属</span>}
          {!record.enabled && <span className="skill-tag muted">已停用</span>}
          <div className="skills-head-actions">
            {!isDraft(record) && (
              <button type="button" className="secondary-button compact" disabled={busy} onClick={props.onUpdate}>
                <Upload aria-hidden="true" />
                更新版本
              </button>
            )}
            <SkillMoreMenu
              enabled={record.enabled}
              busy={busy}
              exportHref={`/api/skills/${encodeURIComponent(record.skillId)}/export?version=${record.version}`}
              onState={props.onState}
            />
          </div>
        </div>
        {record.description && <p className="project-title-note">{record.description}</p>}
      </div>

      <DetailTabs
        label="Skill 详情"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'body', label: '正文' },
          { id: 'files', label: '文件', count: manifest.files.length },
          { id: 'uses', label: '使用记录', count: uses.length },
        ]}
      />

      <DetailTabPanel label="正文" hidden={tab !== 'body'}>
        <div className={`skills-body-box${inlineDraft ? ' editing' : ''}`}>
          <div className="skills-body-bar">
            <span className="skills-body-filename">SKILL.md</span>
            <div className="skills-body-actions">
              {inlineDraft ? (
                <>
                  <Tooltip content="取消编辑（Esc）">
                    <button
                      type="button"
                      className="icon-button skills-body-action"
                      aria-label="取消编辑"
                      disabled={busy}
                      onClick={props.onCancelEdit}
                    >
                      <X aria-hidden="true" />
                    </button>
                  </Tooltip>
                  <Tooltip content="保存（⌘S / Ctrl+S）">
                    <button
                      type="button"
                      className={`icon-button skills-body-action${inlineChanged && inlineDraft.body.trim() ? ' save-ready' : ''}`}
                      aria-label="保存 Skill"
                      disabled={busy || !inlineChanged || !inlineDraft.body.trim()}
                      onClick={props.onSaveEdit}
                    >
                      {busy ? <LoaderCircle className="spin" aria-hidden="true" /> : <Check aria-hidden="true" />}
                    </button>
                  </Tooltip>
                </>
              ) : (
                <Tooltip content="编辑正文">
                  <button
                    type="button"
                    className="icon-button skills-body-action"
                    aria-label="编辑正文"
                    disabled={busy}
                    onClick={props.onStartEdit}
                  >
                    <Pencil aria-hidden="true" />
                  </button>
                </Tooltip>
              )}
            </div>
          </div>
          {inlineDraft ? (
            <textarea
              id="skill-body-editor"
              className="skills-body skills-body-editor"
              aria-label="SKILL.md 正文"
              value={inlineDraft.body}
              onChange={(e) => props.onChangeBody(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                  e.preventDefault();
                  if (!busy && inlineChanged && inlineDraft.body.trim()) props.onSaveEdit();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  props.onCancelEdit();
                } else if (e.key === 'Tab') {
                  e.preventDefault();
                  const el = e.currentTarget;
                  const start = el.selectionStart;
                  const end = el.selectionEnd;
                  const next = `${inlineDraft.body.slice(0, start)}  ${inlineDraft.body.slice(end)}`;
                  props.onChangeBody(next);
                  requestAnimationFrame(() => el.setSelectionRange(start + 2, start + 2));
                }
              }}
              spellCheck={false}
              disabled={busy}
            />
          ) : (
            <pre className="skills-body">{detail.body}</pre>
          )}
        </div>
        {/* 包说明是登记时的中性提示（如宿主扩展仅保留），不是错误。 */}
        {manifest.diagnostics.length > 0 && (
          <ul className="skills-package-notes" aria-label="包说明">
            {manifest.diagnostics.map((d) => (
              <li key={d}>
                <Info aria-hidden="true" />
                {d}
              </li>
            ))}
          </ul>
        )}
      </DetailTabPanel>

      <DetailTabPanel label="文件" hidden={tab !== 'files'}>
        <ul className="skills-files">
          {manifest.files.map((f) => (
            <li key={f.path}>
              <FileText aria-hidden="true" />
              <code>{f.path}</code>
              <small>{formatBytes(f.bytes)}</small>
            </li>
          ))}
        </ul>
      </DetailTabPanel>

      <DetailTabPanel label="使用记录" hidden={tab !== 'uses'}>
        {uses.length ? (
          <ul className="skills-uses">
            {shownUses.map((use) => {
              const action = useAction(use);
              const Icon = action.icon;
              return (
                <li key={use.useId}>
                  <span className="skill-use-icon">
                    <Icon aria-hidden="true" />
                  </span>
                  <span className="skill-use-copy">
                    <strong>
                      {action.label}
                      {use.kind === 'resource' && <code>{use.path}</code>}
                      {use.version !== record.version && <em title={`版本 ${use.version.slice(0, 12)}`}>旧版本</em>}
                    </strong>
                    <small>
                      {use.sessionAvailable && props.onOpenSession ? (
                        <span>
                          <button type="button" className="inline-link" onClick={() => props.onOpenSession!(use.sessionId)}>
                            {use.sessionTitle ?? '工作会话'}
                          </button>
                        </span>
                      ) : (
                        <span>{use.sessionTitle ?? '会话已不可用'}</span>
                      )}
                      <time dateTime={use.createdAt} title={formatTime(use.createdAt)}>
                        {formatUseTime(use.createdAt)}
                      </time>
                    </small>
                  </span>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="section-hint skills-tab-empty">还没有会话读取过这个 Skill。</p>
        )}
      </DetailTabPanel>
    </section>
  );
}

/** 导出、停用、启用与移除：低频操作收在“更多”菜单中，停用与移除另有确认步骤。 */
function SkillMoreMenu({ enabled, busy, exportHref, onState }: {
  enabled: boolean;
  busy: boolean;
  exportHref: string;
  onState: (action: 'enable' | 'disable' | 'remove') => void;
}) {
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLDivElement>(null),
    trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLElement>('a, button:not(:disabled)')?.focus();
    const close = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [open]);
  const choose = (action: 'enable' | 'disable' | 'remove') => {
    setOpen(false);
    trigger.current?.focus();
    onState(action);
  };

  return (
    <div className="skills-more">
      <Tooltip content="更多操作">
        <button
          ref={trigger}
          type="button"
          className="secondary-button compact skills-more-trigger"
          aria-label="更多 Skill 操作"
          aria-expanded={open}
          disabled={busy}
          onClick={() => setOpen((value) => !value)}
        >
          <MoreHorizontal aria-hidden="true" />
        </button>
      </Tooltip>
      {open && (
        <div
          ref={menu}
          className="skills-more-menu"
          role="group"
          aria-label="更多 Skill 操作"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              setOpen(false);
              trigger.current?.focus();
            }
          }}
        >
          <a href={exportHref} download onClick={() => setOpen(false)}>
            <Download aria-hidden="true" />
            导出标准包
          </a>
          <button type="button" onClick={() => choose(enabled ? 'disable' : 'enable')}>
            <Power aria-hidden="true" />
            {enabled ? '停用' : '启用'}
          </button>
          <button type="button" className="danger" onClick={() => choose('remove')}>
            <Trash2 aria-hidden="true" />
            移除
          </button>
        </div>
      )}
    </div>
  );
}
