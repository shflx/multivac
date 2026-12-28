import { useEffect, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode, type RefObject } from 'react';
import type { DailyCommand, DailyItem } from '@multivac/contracts';
import { newCommandId } from '../../data/command-id.js';
import { Tooltip } from '../../components/tooltip.js';
import { Check, Ellipsis, ListChecks, MessageCircle, Pencil, Star, StickyNote, Trash2, type LucideIcon } from 'lucide-react';
import { DailyItemImages } from './daily-image-thumbnail.js';
import { DailyMemo, type MemoPanel } from './daily-memo.js';
import { memoPreview } from './daily-memo-content.js';
import { DailyFields } from './daily-tags.js';
import { dailyDraft, type DailyProject } from './daily-view.js';
import { useDailyMenu } from './use-daily-menu.js';

export type DailyMutate = (command: DailyCommand) => Promise<boolean>;

/** 行操作的两种形态：行尾图标带提示，窄栏菜单直接写出文字。可读名称始终带事项标题，两处一致。 */
function RowAction({ icon: Icon, text, tip = text, name, inMenu, className, buttonRef, expanded, description, disabled, onClick }: {
  icon: LucideIcon; text: string; tip?: string; name: string; inMenu: boolean; className?: string;
  buttonRef?: RefObject<HTMLButtonElement | null>; expanded?: boolean; description?: string | undefined; disabled?: boolean; onClick: () => void;
}) {
  const button = <button type="button" ref={buttonRef} className={className} aria-label={name} aria-expanded={inMenu ? undefined : expanded}
    aria-description={description} disabled={disabled} onClick={onClick}>
    <Icon aria-hidden="true" />{inMenu && <span>{text}</span>}
  </button>;
  return inMenu ? button : <Tooltip content={tip}>{button}</Tooltip>;
}

export function DailyRow({ item, hasSession, onConvert, today, projects, projectNames, mutate, onChange, onOpenSession, openingSession, soon, overdue, onDrag, onDrop, extraActions, menu = false }: {
  hasSession: boolean; onConvert?: (item: DailyItem) => void;
  /** 插在删除之前的附加操作，如「稍后继续」。 */
  extraActions?: ReactNode;
  /** 窄栏形态：行尾只留一个「更多」，操作收进带文字的菜单。 */
  menu?: boolean;
  item: DailyItem; today: string; projects: readonly DailyProject[]; projectNames: readonly DailyProject[]; mutate: DailyMutate; onChange: () => void;
  onOpenSession?: (item: DailyItem) => void; openingSession: boolean;
  soon?: boolean; overdue?: boolean;
  onDrag?: (event: DragEvent, item: DailyItem) => void;
  onDrop?: (event: DragEvent, item: DailyItem) => void;
}) {
  const [panel, setPanel] = useState<'tags' | MemoPanel>(null);
  const tags = panel === 'tags';
  const project = projectNames.find(p => p.projectId === item.projectId);
  const more = useDailyMenu<HTMLDivElement>();
  const memoButton = useRef<HTMLButtonElement>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const deleteArea = useRef<HTMLDivElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const [patch, setPatch] = useState<Partial<ReturnType<typeof dailyDraft>>>({});
  const draft = dailyDraft(item);
  const edited = { ...draft, ...patch };
  const version = () => ({ commandId: newCommandId(), id: item.id, revision: item.revision });
  const sessionLabel = hasSession ? '打开会话' : '新建会话';

  const focusAfterClose = useRef<RefObject<HTMLButtonElement | null> | null>(null);
  const returnFocus = (action: RefObject<HTMLButtonElement | null>) => {
    // 菜单项随菜单消失，窄栏把焦点还给始终存在的「更多」。
    focusAfterClose.current = menu ? more.trigger : action;
  };
  // 保存回执与浏览器帧互不保证顺序。等弹窗移除、按钮重新可用后再聚焦。
  useLayoutEffect(() => {
    const target = focusAfterClose.current;
    focusAfterClose.current = null;
    target?.current?.focus();
  }, [panel, confirmingDelete]);

  const openTags = () => {
    if (panel === 'saving') return;
    setConfirmingDelete(false);
    setPatch({});
    setPanel(tags ? null : 'tags');
  };
  const closeTags = () => {
    if (menu) returnFocus(more.trigger);
    setPatch({});
    setPanel(null);
  };
  const closeMemo = () => { returnFocus(memoButton); setPanel(null); };
  async function saveEdit() {
    const nextTitle = edited.title.trim();
    if (!nextTitle) return;
    if (await mutate({ ...version(), kind: 'edit', item: { ...edited, title: nextTitle } })) closeTags();
  }
  function cancelDelete(restoreFocus = false) {
    if (restoreFocus) returnFocus(deleteButton);
    setConfirmingDelete(false);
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
  const run = (action: () => void) => () => { more.setOpen(false); action(); };
  const actions = <>
    {!menu && <Tooltip content={item.important ? '取消重点' : '标为重点'}><button type="button" className="daily-star" aria-pressed={item.important}
      aria-label={item.important ? '取消重点' : '标为重点'}
      onClick={() => void mutate({ ...version(), kind: 'edit', item: { ...draft, important: !item.important } })}>
      <Star aria-hidden="true" />
    </button></Tooltip>}
    <RowAction icon={StickyNote} text="便签" tip={item.memo ? memoPreview(item.memo) : '添加便签'} name={`便签 ${item.title}`} inMenu={menu}
      buttonRef={memoButton} className={item.memo ? 'has-memo' : ''} description={item.memo ? '已有便签' : undefined}
      expanded={!!panel && !tags} disabled={panel === 'saving'} onClick={run(() => setPanel('memo'))} />
    <RowAction icon={Pencil} text="编辑" tip="编辑详情" name={`编辑详情 ${item.title}`} inMenu={menu} expanded={tags} onClick={run(openTags)} />
    {onOpenSession && <RowAction icon={MessageCircle} text={sessionLabel} name={`${sessionLabel} ${item.title}`} inMenu={menu}
      disabled={openingSession} onClick={run(() => onOpenSession(item))} />}
    {onConvert && <RowAction icon={ListChecks} text="转任务" name={`转任务 ${item.title}`} inMenu={menu} onClick={run(() => onConvert(item))} />}
    {extraActions}
    <RowAction icon={Trash2} text="删除" tip="删除事项" name={`删除事项 ${item.title}`} inMenu={menu} buttonRef={deleteButton}
      className="daily-row-delete" onClick={run(() => setConfirmingDelete(true))} />
  </>;
  return <div className="daily-row-wrap">
    <div className={`daily-row${item.completedAt ? ' finished' : ''}${item.important ? ' starred' : ''}${soon ? ' soon' : ''}${overdue ? ' overdue' : ''}${panel ? ' editing' : ''}${confirmingDelete ? ' confirming-delete' : ''}`}
      draggable={!!onDrag && !panel && !confirmingDelete} onDragStart={event => onDrag?.(event, item)}
      onDragOver={onDrop ? event => event.preventDefault() : undefined} onDrop={event => onDrop?.(event, item)}>
      <button type="button" className="daily-check" role="checkbox" aria-checked={!!item.completedAt}
        aria-label={item.completedAt ? `取消完成 ${item.title}` : `完成 ${item.title}`}
        onClick={() => void mutate({ ...version(), kind: 'complete', completed: !item.completedAt })}>{item.completedAt && <Check size={10} strokeWidth={2.5} aria-hidden="true" />}</button>
      <div className="daily-row-content">
        <div className="daily-row-label">
          {item.time && <Tooltip content={overdue && !item.completedAt ? `已过预定时间 ${item.time}` : undefined}><button type="button" className="daily-time" aria-label={`修改时间 ${item.time}`} onClick={openTags}>{item.time}</button></Tooltip>}
          {!tags ? <button type="button" className="daily-title" onDoubleClick={openTags}>
            {item.title}
          </button> : <input className="daily-title-edit" aria-label="事项标题" value={edited.title} maxLength={200}
            onChange={event => setPatch(current => ({ ...current, title: event.target.value }))} onKeyDown={event => {
              if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.stopPropagation(); closeTags(); }
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); void saveEdit(); }
            }} />}
        </div>
        {(project || item.deadline) && <div className="daily-row-meta">
          {project && <button type="button" className="daily-tag project" onClick={openTags}>{project.name}</button>}
          {item.deadline && <Tooltip content={`${item.deadline.date} ${item.deadline.time}`}><button type="button" className="daily-tag" onClick={openTags}>{item.deadline.date !== (item.date ?? today) && `${item.deadline.date.slice(5)} `}{item.deadline.time} 前</button></Tooltip>}
        </div>}
      </div>
      {confirmingDelete ? <div key="confirm-delete" ref={deleteArea} className="daily-delete-confirm" role="group" aria-label={`确认删除 ${item.title}`}>
        <button type="button" className="daily-delete-cancel" disabled={deleting} autoFocus onClick={() => cancelDelete(true)}>取消</button>
        <button type="button" className="daily-delete-submit" disabled={deleting} onClick={() => void confirmDelete()}>{deleting ? '删除中…' : '确认删除'}</button>
      </div> : menu ? !tags && <div ref={more.area} className="daily-row-more" onKeyDown={more.onKeyDown}>
        <button ref={more.trigger} type="button" className="daily-done-menu" aria-label={`更多操作 ${item.title}`} aria-expanded={more.open}
          onClick={() => more.setOpen(!more.open)}><Ellipsis aria-hidden="true" /></button>
        {more.open && <div ref={more.menu} className="daily-row-menu">{actions}</div>}
      </div> : <div className="daily-row-actions">{actions}</div>}
      {!!item.images?.length && <DailyItemImages images={item.images} />}
    </div>
    {panel && !tags && <DailyMemo item={item} {...(project ? { projectName: project.name } : {})} saving={panel === 'saving'}
      onSaving={value => setPanel(value ? 'saving' : 'memo')} onClose={closeMemo} onChange={onChange} />}
    {tags && <form className="daily-edit-tags" onSubmit={event => {
      event.preventDefault();
      void saveEdit();
    }}>
      <DailyFields item={edited} projects={projects} today={today} showImportant={false} onChange={value => setPatch(current => ({ ...current, ...value }))}
        actions={<><button type="button" className="secondary-button compact" onClick={closeTags}>取消</button><button type="submit" className="primary-button compact" disabled={!edited.title.trim()}>保存</button></>} />
    </form>}
  </div>;
}
