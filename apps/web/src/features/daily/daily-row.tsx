import { useState, type DragEvent } from 'react';
import type { DailyCommand, DailyItem } from '@multivac/contracts';
import { Check, Ellipsis } from 'lucide-react';
import { DailyFields } from './daily-tags.js';
import { carryLabel, dailyDraft, type DailyProject } from './daily-view.js';

export type DailyMutate = (command: DailyCommand) => Promise<boolean>;

export function DailyRow({ item, today, projects, mutate, onOpenTask, soon, carry = false, onDrag, onDrop }: {
  item: DailyItem; today: string; projects: readonly DailyProject[]; mutate: DailyMutate; onOpenTask: (id: string) => void;
  soon?: number | undefined; carry?: boolean;
  onDrag?: (event: DragEvent, item: DailyItem) => void;
  onDrop?: (event: DragEvent, item: DailyItem) => void;
}) {
  const [title, setTitle] = useState<string | null>(null);
  const [tags, setTags] = useState(false);
  const [menu, setMenu] = useState(false);
  const [quote, setQuote] = useState(false);
  const [patch, setPatch] = useState<Partial<ReturnType<typeof dailyDraft>>>({});
  const draft = dailyDraft(item);
  const version = () => ({ commandId: crypto.randomUUID(), id: item.id, revision: item.revision });
  const project = projects.find(p => p.projectId === item.projectId);
  const left = carry && carryLabel(item.date, today);
  const openTags = () => { setPatch({}); setTags(!tags); };
  function saveTitle() {
    if (title?.trim() && title.trim() !== item.title) void mutate({ ...version(), kind: 'edit', item: { ...draft, title: title.trim() } });
    setTitle(null);
  }
  return <div className="daily-row-wrap">
    <div className={`daily-row${item.completedAt ? ' finished' : ''}${item.important ? ' starred' : ''}${soon !== undefined ? ' soon' : ''}`}
      draggable={!!onDrag && title === null && !tags} onDragStart={event => onDrag?.(event, item)}
      onDragOver={onDrop ? event => event.preventDefault() : undefined} onDrop={event => onDrop?.(event, item)}>
      <button type="button" className="daily-time" title="修改时间" disabled={!!item.taskId} onClick={openTags}>{item.time}</button>
      <button type="button" className="daily-check" role="checkbox" aria-checked={!!item.completedAt} disabled={!!item.taskId}
        aria-label={item.completedAt ? `取消完成 ${item.title}` : `完成 ${item.title}`}
        onClick={() => void mutate({ ...version(), kind: 'complete', completed: !item.completedAt })}>{item.completedAt && <Check size={12} />}</button>
      {item.important && <button type="button" className="daily-star" aria-label="重点，修改标签" disabled={!!item.taskId} onClick={openTags}>★</button>}
      {title === null ? <button type="button" className="daily-title" disabled={!!item.taskId} onClick={() => setTitle(item.title)}>
        {item.kind === 'bug' && 'bug：'}{item.title}
      </button> : <input className="daily-title-edit" aria-label="事项标题" autoFocus value={title} maxLength={200}
        onChange={event => setTitle(event.target.value)} onBlur={saveTitle} onKeyDown={event => {
          if (event.key === 'Escape') { event.stopPropagation(); setTitle(null); }
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) saveTitle();
        }} />}
      {project && <button type="button" className="daily-tag project" onClick={openTags} disabled={!!item.taskId}>{project.name}</button>}
      {item.deadline && <button type="button" className="daily-tag" onClick={openTags} disabled={!!item.taskId}
        title={`${item.deadline.date} ${item.deadline.time}`}>{item.deadline.date !== (item.date ?? today) && `${item.deadline.date.slice(5)} `}{item.deadline.time} 前</button>}
      {item.source && <button type="button" className="daily-tag source" aria-expanded={quote} onClick={() => setQuote(!quote)}>{item.source.label}</button>}
      {item.taskId && <button type="button" className="daily-tag" onClick={() => onOpenTask(item.taskId!)}>已转任务 ↗</button>}
      {left && <span className="daily-carry">{left}</span>}
      {soon !== undefined && <span className="daily-tag">{soon} 分钟后</span>}
      <button type="button" className="daily-options" aria-label={`事项操作 ${item.title}`} aria-expanded={menu} onClick={() => setMenu(!menu)}><Ellipsis size={15} /></button>
    </div>
    {quote && <blockquote className="daily-quote">{item.source?.quote}</blockquote>}
    {menu && <div className="daily-inline-actions">
      {!item.taskId && <button type="button" onClick={() => { openTags(); setMenu(false); }}>修改标签</button>}
      <button type="button" onClick={() => { if (window.confirm('删除这条事项？')) void mutate({ ...version(), kind: 'delete' }); }}>删除</button>
    </div>}
    {tags && <form className="daily-edit-tags" onSubmit={async event => {
      event.preventDefault();
      if (await mutate({ ...version(), kind: 'edit', item: { ...draft, ...patch } })) setTags(false);
    }}>
      <DailyFields item={{ ...draft, ...patch }} projects={projects} today={today} onChange={value => setPatch({ ...patch, ...value })} />
      <div className="daily-inline-actions"><button type="button" onClick={() => setTags(false)}>取消</button><button type="submit">保存</button></div>
    </form>}
  </div>;
}
