import { useLayoutEffect, useRef, useState, type DragEvent } from 'react';
import type { DailyCommand, DailyItem } from '@multivac/contracts';
import { newCommandId } from '../../data/command-id.js';
import { Tooltip } from '../../components/tooltip.js';
import { Check, Ellipsis, Hourglass, ListChecks, MessageCircle, Star, Trash2 } from 'lucide-react';
import { DailyItemImages } from './daily-image-thumbnail.js';
import { DailyMemo, type MemoPanel } from './daily-memo.js';
import { dailyDraft, type DailyProject } from './daily-view.js';
import { useDailyMenu } from './use-daily-menu.js';

export type DailyMutate = (command: DailyCommand) => Promise<boolean>;

export function DailyRow({ item, hasSession, onConvert, onPark, parkExpanded, hideTime = false, today, projects, projectNames, mutate, onChange, onOpenSession, openingSession, soon, overdue, onDrag, onDrop, menu = false }: {
  hasSession: boolean;
  onConvert?: (item: DailyItem) => void;
  /** 进行中事项的「稍后继续」入口，收纳在更多菜单中。 */
  onPark?: () => void;
  parkExpanded?: boolean;
  /** 进行中卡片内标题旁只显示项目，不显示时间和截止时间。 */
  hideTime?: boolean;
  /** 窄栏形态（已完成右栏）：行尾只留一个「更多」，操作收进带文字的菜单。 */
  menu?: boolean;
  item: DailyItem; today: string; projects: readonly DailyProject[]; projectNames: readonly DailyProject[]; mutate: DailyMutate; onChange: () => void;
  onOpenSession?: (item: DailyItem) => void; openingSession: boolean;
  soon?: boolean; overdue?: boolean;
  onDrag?: (event: DragEvent, item: DailyItem) => void;
  onDrop?: (event: DragEvent, item: DailyItem) => void;
}) {
  const [panel, setPanel] = useState<MemoPanel>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const titleButton = useRef<HTMLButtonElement>(null);
  const more = useDailyMenu<HTMLDivElement>();
  const project = projectNames.find(p => p.projectId === item.projectId);
  const draft = dailyDraft(item);
  const version = () => ({ commandId: newCommandId(), id: item.id, revision: item.revision });
  const sessionLabel = hasSession ? '打开会话' : '新建会话';

  // 详情关闭、标题重新挂载后再聚焦，避免保存回执与浏览器帧的时序影响。
  const restoreTitleFocus = useRef(false);
  useLayoutEffect(() => {
    if (panel === null && restoreTitleFocus.current) {
      restoreTitleFocus.current = false;
      titleButton.current?.focus();
    }
  }, [panel]);

  const openDetail = () => {
    if (panel === 'saving') return;
    more.setOpen(false);
    setConfirmingDelete(false);
    setPanel('memo');
  };

  const closeDetail = () => {
    restoreTitleFocus.current = true;
    setPanel(null);
  };

  const closeMenu = () => {
    more.setOpen(false);
    setConfirmingDelete(false);
  };

  const toggleMenu = () => {
    setConfirmingDelete(false);
    more.setOpen(!more.open);
  };

  async function handleMenuDelete() {
    if (deleting) return;
    if (!confirmingDelete) {
      setConfirmingDelete(true);
      return;
    }
    setDeleting(true);
    try {
      if (await mutate({ ...version(), kind: 'delete' })) closeMenu();
    } finally {
      setDeleting(false);
    }
  }

  const showTime = !!item.time && !hideTime;
  const showDeadline = !!item.deadline && !hideTime;
  const hasTopMenuItems = (menu && !!onOpenSession) || !!onConvert || !!onPark;

  const menuContent = <div ref={more.menu} className="daily-row-menu">
    {menu && onOpenSession && <button type="button" aria-label={`${sessionLabel} ${item.title}`} disabled={openingSession}
      onClick={() => { closeMenu(); onOpenSession(item); }}>
      <MessageCircle aria-hidden="true" /><span>{sessionLabel}</span>
    </button>}
    {onConvert && <button type="button" aria-label={`转任务 ${item.title}`}
      onClick={() => { closeMenu(); onConvert(item); }}>
      <ListChecks aria-hidden="true" /><span>转任务</span>
    </button>}
    {onPark && <button type="button" aria-label={`稍后继续 ${item.title}`} aria-expanded={parkExpanded}
      onClick={() => { closeMenu(); onPark(); }}>
      <Hourglass aria-hidden="true" /><span>稍后继续</span>
    </button>}
    {hasTopMenuItems && <div className="daily-row-menu-divider" role="separator" />}
    <button
      type="button"
      className={`daily-row-delete${confirmingDelete ? ' confirming' : ''}`}
      aria-label={confirmingDelete ? `确认删除 ${item.title}` : `删除事项 ${item.title}`}
      disabled={deleting}
      onClick={() => void handleMenuDelete()}
    >
      <Trash2 aria-hidden="true" />
      <span>{deleting ? '删除中…' : confirmingDelete ? '确认删除？' : '删除事项'}</span>
    </button>
  </div>;

  return <div className="daily-row-wrap">
    <div className={`daily-row${item.completedAt ? ' finished' : ''}${item.important ? ' starred' : ''}${soon ? ' soon' : ''}${overdue ? ' overdue' : ''}${panel ? ' editing' : ''}${more.open ? ' menu-open' : ''}`}
      draggable={!!onDrag && !panel && !more.open} onDragStart={event => onDrag?.(event, item)}
      onDragOver={onDrop ? event => event.preventDefault() : undefined} onDrop={event => onDrop?.(event, item)}>
      <button type="button" className="daily-check" role="checkbox" aria-checked={!!item.completedAt}
        aria-label={item.completedAt ? `取消完成 ${item.title}` : `完成 ${item.title}`}
        onClick={() => void mutate({ ...version(), kind: 'complete', completed: !item.completedAt })}>
        {item.completedAt && <Check size={10} strokeWidth={2.5} aria-hidden="true" />}
      </button>
      <div className="daily-row-content">
        <div className="daily-row-label">
          {showTime && <Tooltip content={overdue && !item.completedAt ? `已过预定时间 ${item.time}` : undefined}>
            <button type="button" className="daily-time" aria-label={`查看时间 ${item.time}`} onClick={openDetail}>{item.time}</button>
          </Tooltip>}
          <button ref={titleButton} type="button" className="daily-title" onClick={openDetail}>
            {item.title}
          </button>
        </div>
        {(project || showDeadline) && <div className="daily-row-meta">
          {project && <button type="button" className="daily-tag project" onClick={openDetail}>{project.name}</button>}
          {showDeadline && <Tooltip content={`${item.deadline!.date} ${item.deadline!.time}`}>
            <button type="button" className="daily-tag" onClick={openDetail}>
              {item.deadline!.date !== (item.date ?? today) && `${item.deadline!.date.slice(5)} `}{item.deadline!.time} 前
            </button>
          </Tooltip>}
        </div>}
      </div>
      {menu ? <div ref={more.area} className="daily-row-more" onKeyDown={more.onKeyDown}>
        <button ref={more.trigger} type="button" className="daily-done-menu" aria-label={`更多操作 ${item.title}`} aria-expanded={more.open}
          onClick={toggleMenu}><Ellipsis aria-hidden="true" /></button>
        {more.open && menuContent}
      </div> : <div className="daily-row-actions">
        <Tooltip content={item.important ? '取消重点' : '标为重点'}>
          <button type="button" className="daily-star" aria-pressed={item.important}
            aria-label={item.important ? '取消重点' : '标为重点'}
            onClick={() => void mutate({ ...version(), kind: 'edit', item: { ...draft, important: !item.important } })}>
            <Star aria-hidden="true" />
          </button>
        </Tooltip>
        {onOpenSession && <Tooltip content={sessionLabel}>
          <button type="button" aria-label={`${sessionLabel} ${item.title}`} disabled={openingSession}
            onClick={() => onOpenSession(item)}>
            <MessageCircle aria-hidden="true" />
          </button>
        </Tooltip>}
        <div ref={more.area} className="daily-row-more-inline" onKeyDown={more.onKeyDown}>
          <Tooltip content="更多操作">
            <button ref={more.trigger} type="button" aria-label={`更多操作 ${item.title}`} aria-expanded={more.open}
              onClick={toggleMenu}><Ellipsis aria-hidden="true" /></button>
          </Tooltip>
          {more.open && menuContent}
        </div>
      </div>}
      {!!item.images?.length && <DailyItemImages images={item.images} />}
    </div>
    {panel && <DailyMemo item={item} today={today} projects={projects} projectNames={projectNames}
      saving={panel === 'saving'} onSaving={value => setPanel(value ? 'saving' : 'memo')}
      onClose={closeDetail} onChange={onChange} />}
  </div>;
}
