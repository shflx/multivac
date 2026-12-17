import { useEffect, useRef, useState, type DragEvent } from 'react';
import type { DailyCommand, DailyItem } from '@multivac/contracts';
import { newCommandId } from '../../data/command-id.js';
import { Tooltip } from '../../components/tooltip.js';
import { Check, MessageCircle, Pencil, Star, Trash2 } from 'lucide-react';
import { DailyItemImages } from './daily-image-thumbnail.js';
import { useDailyMemo, type MemoPanel } from './daily-memo.js';
import { DailyFields } from './daily-tags.js';
import { dailyDraft, type DailyProject } from './daily-view.js';

export type DailyMutate = (command: DailyCommand) => Promise<boolean>;

export function DailyRow({ item, today, projects, mutate, onChange, onOpenTask, onOpenSession, openingSession, soon, overdue, onDrag, onDrop }: {
  item: DailyItem; today: string; projects: readonly DailyProject[]; mutate: DailyMutate; onChange: () => void; onOpenTask?: (id: string) => void;
  onOpenSession?: (item: DailyItem) => void; openingSession: boolean;
  soon?: boolean; overdue?: boolean;
  onDrag?: (event: DragEvent, item: DailyItem) => void;
  onDrop?: (event: DragEvent, item: DailyItem) => void;
}) {
  const [panel, setPanel] = useState<'tags' | MemoPanel>(null);
  const tags = panel === 'tags';
  const project = projects.find(p => p.projectId === item.projectId);
  const memo = useDailyMemo({ item, panel: tags ? null : panel, setPanel, onChange, ...(project ? { projectName: project.name } : {}) });
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const deleteArea = useRef<HTMLDivElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const [patch, setPatch] = useState<Partial<ReturnType<typeof dailyDraft>>>({});
  const draft = dailyDraft(item);
  const edited = { ...draft, ...patch };
  const version = () => ({ commandId: newCommandId(), id: item.id, revision: item.revision });
  const sessionLabel = item.sessionId ? '打开会话' : '新建会话';
  const openTags = () => {
    if (panel === 'saving') return;
    setConfirmingDelete(false);
    setPatch({});
    setPanel(tags ? null : 'tags');
  };
  const closeTags = () => { setPatch({}); setPanel(null); };
  async function saveEdit() {
    const nextTitle = edited.title.trim();
    if (!nextTitle) return;
    if (await mutate({ ...version(), kind: 'edit', item: { ...edited, title: nextTitle } })) closeTags();
  }
  function cancelDelete(restoreFocus = false) {
    setConfirmingDelete(false);
    if (restoreFocus) requestAnimationFrame(() => deleteButton.current?.focus());
  }
  async function confirmDelete() {
    if (deleting) return;
    setDeleting(true);
    try {
      if (await mutate({ ...version(), kind: 'delete' })) setConfirmingDelete(false);
    } finally { setDeleting(false); }
  }
  useEffect(() => {
    if (!confirmingDelete) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !deleteArea.current?.contains(event.target)) setConfirmingDelete(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        cancelDelete(true);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [confirmingDelete]);
  return <div className="daily-row-wrap">
    <div className={`daily-row${item.completedAt ? ' finished' : ''}${item.important ? ' starred' : ''}${soon ? ' soon' : ''}${overdue ? ' overdue' : ''}${panel ? ' editing' : ''}${confirmingDelete ? ' confirming-delete' : ''}`}
      draggable={!!onDrag && !panel && !confirmingDelete} onDragStart={event => onDrag?.(event, item)}
      onDragOver={onDrop ? event => event.preventDefault() : undefined} onDrop={event => onDrop?.(event, item)}>
      <button type="button" className="daily-check" role="checkbox" aria-checked={!!item.completedAt} disabled={!!item.taskId}
        aria-label={item.completedAt ? `取消完成 ${item.title}` : `完成 ${item.title}`}
        onClick={() => void mutate({ ...version(), kind: 'complete', completed: !item.completedAt })}>{item.completedAt && <Check size={10} strokeWidth={2.5} aria-hidden="true" />}</button>
      <div className="daily-row-content">
        <div className="daily-row-label">
          {item.time && <Tooltip content={overdue && !item.completedAt ? `已过预定时间 ${item.time}` : undefined}><button type="button" className="daily-time" aria-label={`修改时间 ${item.time}`} disabled={!!item.taskId} onClick={openTags}>{item.time}</button></Tooltip>}
          {!tags ? <button type="button" className="daily-title" disabled={!!item.taskId} onDoubleClick={() => { if (!item.taskId) openTags(); }}>
            {item.title}
          </button> : <input className="daily-title-edit" aria-label="事项标题" value={edited.title} maxLength={200}
            onChange={event => setPatch(current => ({ ...current, title: event.target.value }))} onKeyDown={event => {
              if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.stopPropagation(); closeTags(); }
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); void saveEdit(); }
            }} />}
        </div>
        {(project || item.deadline || item.taskId) && <div className="daily-row-meta">
          {project && <button type="button" className="daily-tag project" onClick={openTags} disabled={!!item.taskId}>{project.name}</button>}
          {item.deadline && <Tooltip content={`${item.deadline.date} ${item.deadline.time}`}><button type="button" className="daily-tag" onClick={openTags} disabled={!!item.taskId}>{item.deadline.date !== (item.date ?? today) && `${item.deadline.date.slice(5)} `}{item.deadline.time} 前</button></Tooltip>}
          {item.taskId && (onOpenTask
            ? <button type="button" className="daily-tag" onClick={() => onOpenTask(item.taskId!)}>已转任务 ↗</button>
            : <span className="daily-tag">已转任务</span>)}
        </div>}
      </div>
      {confirmingDelete ? <div key="confirm-delete" ref={deleteArea} className="daily-delete-confirm" role="group" aria-label={`确认删除 ${item.title}`}>
        <button type="button" className="daily-delete-cancel" disabled={deleting} autoFocus onClick={() => cancelDelete(true)}>取消</button>
        <button type="button" className="daily-delete-submit" disabled={deleting} onClick={() => void confirmDelete()}>{deleting ? '删除中…' : '确认删除'}</button>
      </div> : <div className="daily-row-actions">
        <Tooltip content={item.important ? '取消重点' : '标为重点'}><button type="button" className="daily-star" aria-pressed={item.important}
          aria-label={item.important ? '取消重点' : '标为重点'}
          disabled={!!item.taskId}
          onClick={() => void mutate({ ...version(), kind: 'edit', item: { ...draft, important: !item.important } })}>
          <Star size={13} strokeWidth={1.75} aria-hidden="true" />
        </button></Tooltip>
        {memo.button}
        {!item.taskId && <Tooltip content="编辑详情"><button type="button" aria-label={`编辑详情 ${item.title}`} aria-expanded={tags} onClick={openTags}>
          <Pencil size={13} strokeWidth={1.75} aria-hidden="true" />
        </button></Tooltip>}
        {onOpenSession && <Tooltip content={sessionLabel}><button type="button" aria-label={`${sessionLabel} ${item.title}`}
          disabled={openingSession} onClick={() => onOpenSession(item)}>
          <MessageCircle aria-hidden="true" />
        </button></Tooltip>}
        <Tooltip content="删除事项"><button ref={deleteButton} type="button" className="daily-row-delete" aria-label={`删除事项 ${item.title}`} onClick={() => setConfirmingDelete(true)}>
          <Trash2 size={13} strokeWidth={1.75} aria-hidden="true" />
        </button></Tooltip>
      </div>}
      {!!item.images?.length && <DailyItemImages images={item.images} />}
    </div>
    {memo.editor}
    {tags && <form className="daily-edit-tags" onSubmit={event => {
      event.preventDefault();
      void saveEdit();
    }}>
      <DailyFields item={edited} projects={projects} today={today} showImportant={false} onChange={value => setPatch(current => ({ ...current, ...value }))}
        actions={<><button type="button" className="secondary-button compact" onClick={closeTags}>取消</button><button type="submit" className="primary-button compact" disabled={!edited.title.trim()}>保存</button></>} />
    </form>}
  </div>;
}
