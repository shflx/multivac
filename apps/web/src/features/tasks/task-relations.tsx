import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Task } from '@multivac/contracts';
import { newCommandId } from '../../data/command-id.js';
import { Plus } from 'lucide-react';
import { AssistantApiError } from '../../data/assistant-api.js';
import { Tooltip } from '../../components/tooltip.js';
import { useTasks } from './tasks-provider.js';
import { TaskRelationContext } from './task-relation-queries.js';
import { useRelationQuery } from './task-picker.js';
import { TaskRelationshipFields } from './task-relationship-fields.js';
import { taskStatusView } from './task-panel-state.js';
import { useTaskRequests } from './task-requests-provider.js';

type OpenTask = (id: string, trigger: HTMLElement) => void;

/** 关系任务整行可打开，标题与真实状态各占一列。 */
function RelationTaskButton({ task, onOpen }: { task: Task; onOpen: OpenTask }) {
  const { requests } = useTaskRequests();
  const { relations } = useTasks();
  const status = taskStatusView(task, requests, relations[task.taskId]);
  return <button type="button" className="task-relation-link task-relation-row" data-opens={`task:${task.taskId}`} onClick={(event) => onOpen(task.taskId, event.currentTarget)}>
    <strong title={task.title}>{task.title}</strong>
    <span className={`task-status ${status.tone}`}>{status.label}</span>
  </button>;
}

function ChildTasks({ taskId, onOpen }: { taskId: string; onOpen: OpenTask }) {
  const { tasks } = useTasks();
  const page = useRelationQuery({ parentTaskId: taskId });
  const cache = new Map(tasks.map((task) => [task.taskId, task]));
  return <div className="task-relation-page">
    <ul className="task-relation-items">{page.ids.map((id) => {
      const task = cache.get(id);
      if (!task || task.parentTaskId !== taskId) return null;
      return <li key={id}><RelationTaskButton task={task} onOpen={onOpen} /></li>;
    })}</ul>
    {page.loading && <p role="status" className="loading-reveal">正在读取子任务…</p>}
    {page.error && <p role="alert">{page.error}<button type="button" className="inline-link" onClick={() => void page.reader?.refresh()}>重试关系列表</button></p>}
    {!page.loading && !page.error && !page.ids.length && <p className="task-muted">暂无直属子任务</p>}
    {page.nextOffset !== null && <button type="button" className="inline-link" disabled={page.loading} onClick={() => void page.reader?.refresh(true)}>加载更多子任务</button>}
    {page.nextOffset !== null && <small className="task-muted">已读取 {page.ids.length} / {page.total} 项</small>}
  </div>;
}

/** 编辑基于打开时的 revision；外部更新只更新事实，保留本地待保存的选择。 */
export function TaskRelations({ task, onOpen, onCreateChild }: { task: Task; onOpen: OpenTask; onCreateChild: () => void }) {
  const { store, tasks, relationVersion } = useTasks();
  const reader = useMemo(() => store ? new TaskRelationContext(store, task.taskId) : null, [store, task.taskId]);
  const context = useSyncExternalStore(reader!.subscribe, reader!.snapshot);
  useEffect(() => { void reader?.refresh(); return () => reader?.dispose(); }, [reader, relationVersion, task.revision]);
  const [editing, setEditing] = useState<Task | null>(null);
  const [parent, setParent] = useState<string | null>(null);
  const [dependencies, setDependencies] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const submitting = useRef(false);
  const command = useRef<{ key: string; commandId: string } | null>(null);
  const region = useRef<HTMLElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (error && !busy && !saveButton.current?.disabled) saveButton.current?.focus(); }, [error, busy]);
  const cache = new Map(tasks.map((item) => [item.taskId, item]));
  const facts = context.value;
  const currentFacts = facts && facts.revision === task.revision && facts.version === relationVersion ? facts : null;
  const ready = !!currentFacts && !context.loading && !context.error;
  const invalid = [parent, ...dependencies].some((id) => id && (!cache.has(id) || cache.get(id)!.projectId !== task.projectId));
  const parentInvalid = !!facts?.parentChangeReason && parent !== task.parentTaskId;
  const patch = { parentTaskId: parent, dependencyIds: [...dependencies].sort() };
  const key = JSON.stringify({ revision: editing?.revision, patch });
  const retryable = !!error && !conflict && command.current?.key === key;
  function begin() { setEditing(task); setParent(task.parentTaskId); setDependencies([...task.dependencyIds]); setError(''); setConflict(false); command.current = null; }
  function end() { setEditing(null); setError(''); setConflict(false); requestAnimationFrame(() => { if (editButton.current && !editButton.current.disabled) editButton.current.focus(); else region.current?.focus({ preventScroll: true }); }); }
  async function save() {
    if (!store || !editing || submitting.current || conflict || (!retryable && (!ready || facts?.editReason || invalid || parentInvalid || editing.revision !== task.revision))) return;
    submitting.current = true; setBusy(true); setError('');
    if (command.current?.key !== key) command.current = { key, commandId: newCommandId() };
    try { await store.update(editing, patch, command.current.commandId); end(); }
    catch (failure) {
      setError(failure instanceof Error ? failure.message : '关系未保存。');
      if (failure instanceof AssistantApiError && failure.code === 'TASK_CONFLICT') { setConflict(true); void reader?.refresh(); }
    } finally { submitting.current = false; setBusy(false); }
  }
  function link(id: string) {
    const item = cache.get(id);
    return item ? <RelationTaskButton task={item} onOpen={onOpen} />
      : <span className="task-muted">任务已失效或尚未读取</span>;
  }
  const parentTitle = task.parentTaskId ? cache.get(task.parentTaskId)?.title ?? (currentFacts?.summary.parent?.taskId === task.parentTaskId ? currentFacts.summary.parent.title : null) : null;
  const unmet = facts && ready ? facts.summary.dependencies.total - facts.summary.dependencies.done : 0;
  const hasChildren = !currentFacts || currentFacts.summary.children.total > 0;
  // 只有一类关系时，区块标题直接写这一类并去掉左侧类别列；多类并存时保留类别列区分。
  const kinds = [task.parentTaskId && '父任务', task.dependencyIds.length > 0 && '前置任务', ready && currentFacts!.summary.children.total > 0 && '子任务'].filter(Boolean) as string[];
  const single = !editing && ready && kinds.length === 1 ? kinds[0]! : null;
  const dependencySummary = ready && task.dependencyIds.length > 0 && <small className={unmet ? 'warn' : ''}>{unmet ? `${unmet} 项未满足` : '已满足'}</small>;
  const dependencyList = <ul className="task-relation-items">{task.dependencyIds.map((id) => <li key={id}>{facts?.missingDependencyIds.includes(id) ? <span className="task-muted">前置任务已失效</span> : link(id)}</li>)}</ul>;
  return <section ref={region} tabIndex={-1} className={`task-relations ${single ? 'single' : ''}`} aria-label="任务关系">
    <div className="task-section-header">
      <h3>{single ?? '任务关系'}{single === '前置任务' && dependencySummary}</h3>
      {!editing && <div className="task-section-actions">
        <button type="button" className="inline-link task-section-action" onClick={onCreateChild}><Plus aria-hidden="true" />创建子任务</button>
        <Tooltip content={facts?.editReason ?? undefined}><button ref={editButton} type="button" className="inline-link task-section-action" disabled={!ready || !!facts?.editReason} onClick={begin}>编辑关系</button></Tooltip>
      </div>}
    </div>
    {editing ? <div className="task-relation-editor" onKeyDown={(event) => { event.stopPropagation(); if (event.key === 'Escape' && !busy) { event.preventDefault(); end(); } }}>
      <TaskRelationshipFields taskId={task.taskId} projectId={task.projectId} parentTaskId={parent} dependencyIds={dependencies} onParent={setParent} onDependencies={setDependencies} disabled={busy || !ready || !!facts?.editReason} parentReason={facts?.parentChangeReason ?? null} />
      {parentInvalid && <p className="task-muted">当前父关系不可更改，待保存的选择仍保留。<button type="button" className="inline-link" disabled={busy || !ready} onClick={() => setParent(task.parentTaskId)}>恢复当前父任务</button></p>}
      {error && <p role="alert" className="task-create-error">{error}</p>}
      {(conflict || editing.revision !== task.revision) && <div className="task-relation-conflict"><p>任务已更新，你的选择仍保留。当前父任务：{task.parentTaskId ? cache.get(task.parentTaskId)?.title ?? task.parentTaskId : '无'}；当前前置任务：{task.dependencyIds.map((id) => cache.get(id)?.title ?? id).join('、') || '无'}。核对后再保存。</p><button type="button" className="inline-link" disabled={!ready || busy || !!facts?.editReason} onClick={() => { setEditing(task); setConflict(false); setError(''); command.current = null; }}>使用最新版本重新核对</button></div>}
      {/* 编辑中途任务进入不可修改状态时，在保存按钮上方说明原因。 */}
      {facts?.editReason && <p className="task-muted">{facts.editReason}</p>}
      <div className="task-relation-controls"><button ref={saveButton} type="button" className="primary-button" disabled={busy || conflict || (!retryable && (!ready || !!facts?.editReason || editing.revision !== task.revision || invalid || parentInvalid))} onClick={() => void save()}>{busy ? '保存中…' : retryable ? '重试保存' : '保存关系'}</button><button type="button" className="secondary-button" disabled={busy} onClick={end}>取消编辑</button></div>
      <p className="task-muted">父子关系只组织目标，不隐含依赖、先后顺序或自动执行、自动完成。</p>
    </div> : <>
      {/* 与速览一致：左侧为关系类别及其汇总，右侧为可打开的任务行；未满足用提醒色表示，不另写说明句。 */}
      {task.parentTaskId && <div className="task-relation-group">
        <div className="task-relation-group-label"><span>父任务</span></div>
        <div className="task-relation-group-body">{parentTitle ? <button type="button" className="task-relation-link task-relation-card" data-opens={`task:${task.parentTaskId}`} onClick={(event) => onOpen(task.parentTaskId!, event.currentTarget)}><strong>{parentTitle}</strong></button> : <span className="task-muted">{context.loading ? '正在读取父任务' : '父任务暂不可用'}</span>}</div>
      </div>}
      {task.dependencyIds.length > 0 && <div className="task-relation-group">
        <div className="task-relation-group-label"><span>前置任务</span>{dependencySummary}</div>
        <div className="task-relation-group-body">{dependencyList}</div>
      </div>}
      {hasChildren && <section className="task-relation-group" aria-label="直属子任务">
        {/* 每行已显示子任务的真实状态，这里不再重复统计完成数；超过一页时列表底部说明已读取数量。 */}
        <div className="task-relation-group-label"><span>子任务</span></div>
        <div className="task-relation-group-body"><ChildTasks taskId={task.taskId} onOpen={onOpen} /></div>
      </section>}
      {/* 不可编辑的原因只放在“编辑关系”按钮的提示里，不作为区块正文，避免像报错。 */}
      {ready && !task.parentTaskId && !task.dependencyIds.length && !currentFacts!.summary.children.total && <p className="task-muted">暂无关联任务</p>}
      {(context.loading || context.error) && <div className="task-relation-meta">
        {context.loading && <p role="status" className="task-muted">正在核对任务关系…</p>}
        {context.error && <p role="alert">{context.error}<button type="button" className="inline-link" onClick={() => void reader?.refresh()}>重试任务关系</button></p>}
      </div>}
    </>}
  </section>;
}

/** 无法定位到单个任务的汇总行，点击后展开完整详情。 */
const EXPAND = '';

/** 侧栏速览中的关系汇总：父任务、前置任务与子任务各一行；能定位到具体任务时直接跳转，否则展开完整详情。 */
export function TaskRelationOverview({ task, onOpen, onExpand }: { task: Task; onOpen: OpenTask; onExpand: (trigger: HTMLElement) => void }) {
  const { relations } = useTasks();
  const summary = relations[task.taskId];
  if (!summary) return null;
  const { parent, dependencies, children } = summary;
  const unmet = dependencies.total - dependencies.done;
  if (!parent && !dependencies.total && !children.total) return null;
  const row = (label: string, value: string, state: string, target: string, tone = '') => <button type="button" className="task-overview-row" data-opens={target === EXPAND ? `page:${label}` : `task:${target}`}
    onClick={(event) => target === EXPAND ? onExpand(event.currentTarget) : onOpen(target, event.currentTarget)}>
    <span className="task-overview-label">{label}</span><span className="task-overview-value" title={value}>{value}</span><span className={`task-overview-state ${tone}`}>{state}</span>
  </button>;

  return <section className="task-relations task-relation-overview" aria-label="任务关系">
    <div className="task-section-header"><h3>任务关系</h3></div>
    {parent && row('父任务', parent.title, '', parent.taskId)}
    {!!dependencies.total && row('前置任务', unmet && dependencies.firstUnmet ? dependencies.firstUnmet.title + (unmet > 1 ? ` 等 ${unmet} 项` : '') : `${dependencies.total} 项`, unmet ? '未满足' : '已满足',
      unmet && dependencies.firstUnmet ? dependencies.firstUnmet.taskId : EXPAND, unmet ? 'warn' : '')}
    {!!children.total && row('子任务', `${children.total} 项`, `已完成 ${children.done} / ${children.total}`, EXPAND)}
  </section>;
}
