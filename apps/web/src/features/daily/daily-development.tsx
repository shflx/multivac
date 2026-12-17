import { useEffect, useRef, useState } from 'react';
import { Check, MessageCircle, Trash2 } from 'lucide-react';
import { dailyDate, type DailyConvert, type DailyItem } from '@multivac/contracts';
import { newCommandId } from '../../data/command-id.js';
import { Tooltip } from '../../components/tooltip.js';
import { useTasks } from '../tasks/tasks-provider.js';
import { convertDailyDevelopment } from './daily-api.js';
import { DailyItemImages } from './daily-image-thumbnail.js';
import { useDailyMemo, type MemoPanel } from './daily-memo.js';
import type { DailyMutate } from './daily-row.js';
import { ProjectSelect } from './daily-tags.js';
import { dayLabel, groupDaily, type DailyProject } from './daily-view.js';

function ConvertPanel({ item, projects, onClose, onConverted, onOpenTask }: {
  item: DailyItem; projects: readonly DailyProject[]; onClose: () => void; onConverted: () => void; onOpenTask: (id: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const command = useRef<DailyConvert | null>(null);
  const { store } = useTasks();
  const [projectId, setProjectId] = useState(projects.some(project => project.projectId === item.projectId) ? item.projectId : null);
  const [title, setTitle] = useState(item.title);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [createdTaskId, setCreatedTaskId] = useState<string | null>(null);
  useEffect(() => { if (dialog.current && !dialog.current.open) dialog.current.showModal(); }, []);
  const quote = item.source?.quote;
  const canCreate = !!projectId && !!title.trim() && !busy && !createdTaskId;
  const close = createdTaskId ? onConverted : onClose;

  async function create(start: boolean) {
    if (!canCreate || !projectId || (start && !store)) return;
    const previous = command.current;
    const next = previous?.projectId === projectId && previous.title === title.trim() ? previous
      : { commandId: newCommandId(), id: item.id, revision: item.revision, title: title.trim(), projectId };
    command.current = next;
    setBusy(true);
    setError('');
    let taskId: string | null = null;
    try {
      const receipt = await convertDailyDevelopment(next);
      const converted = receipt.items.find(value => value.id === item.id);
      taskId = converted?.taskId ?? null;
      if (!taskId) throw new Error('未收到转换后的任务。');
      if (start && store) {
        const { task, attachments } = await store.detail(taskId);
        // 转换先复制图片，启动时固定已登记的附件。缺失的原图需要在任务里补齐。
        if (converted?.images?.some(image => !attachments?.some(attachment => attachment.sha256 === image.id))) {
          throw new Error('图片附件未全部转入。请在任务中补齐后启动。');
        }
        await store.control(task, 'start');
      }
      onConverted();
      if (start) onOpenTask(taskId);
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : '结果待核对。';
      if (taskId) {
        setCreatedTaskId(taskId);
        setError(`任务已创建，启动未确认。${message}`);
      } else setError(message);
    } finally {
      setBusy(false);
    }
  }

  return <dialog ref={dialog} className="daily-dialog daily-convert" aria-labelledby="daily-convert-title"
    onCancel={event => { event.preventDefault(); if (!busy) close(); }} onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}>
    <form onSubmit={event => { event.preventDefault(); void create(false); }}>
      <header><h2 id="daily-convert-title">转成任务</h2></header>
      <div className="daily-convert-fields">
        <fieldset disabled={busy || !!createdTaskId}>
          <div className="daily-select-field"><span>项目</span><ProjectSelect projects={projects} value={projectId} onChange={setProjectId} empty="选择项目" disabled={busy || !!createdTaskId} /></div>
          <label>标题<input value={title} maxLength={200} onChange={event => setTitle(event.target.value)} required /></label>
        </fieldset>
        <div>说明<div className="daily-convert-description">{item.title}{quote && quote !== item.title && `\n\n原话：${quote}`}</div></div>
        {!!item.images?.length && <div className="daily-convert-images">
          <span>附带图片（将同步带入任务）</span>
          <DailyItemImages images={item.images} portalRoot={dialog.current} />
        </div>}
        {error && <p role="alert">{error}</p>}
      </div>
      <footer>
        {createdTaskId ? <>
          <button type="button" onClick={close}>关闭</button>
          <button type="button" className="daily-primary" onClick={() => { onConverted(); onOpenTask(createdTaskId); }}>查看任务</button>
        </> : <>
          <button type="button" disabled={busy} onClick={close}>取消</button>
          <button type="submit" disabled={!canCreate}>创建任务</button>
          <button type="button" className="daily-primary" disabled={!canCreate || !store} onClick={() => void create(true)}>创建并启动</button>
        </>}
      </footer>
    </form>
  </dialog>;
}

function DevelopmentCard({ item, day, timeText, projectName, openingSession, mutate, onChange, onOpenSession, onConvert }: {
  item: DailyItem; day: string; timeText: string; projectName?: string; openingSession: boolean;
  mutate: DailyMutate; onChange: () => void; onOpenSession?: (item: DailyItem) => void; onConvert?: (item: DailyItem) => void;
}) {
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [panel, setPanel] = useState<MemoPanel>(null);
  const memo = useDailyMemo({ item, panel, setPanel, onChange, className: 'daily-development-icon', disabled: busy, ...(projectName ? { projectName } : {}) });
  const deleteArea = useRef<HTMLDivElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const sessionLabel = item.sessionId ? '打开会话' : '新建会话';
  const version = () => ({ commandId: newCommandId(), id: item.id, revision: item.revision });

  function cancelDelete(restoreFocus = false) {
    setConfirmingDelete(false);
    if (restoreFocus) requestAnimationFrame(() => deleteButton.current?.focus());
  }

  async function complete() {
    if (busy) return;
    setBusy(true);
    try { await mutate({ ...version(), kind: 'complete', completed: true }); }
    finally { setBusy(false); }
  }

  async function confirmDelete() {
    if (busy) return;
    setBusy(true);
    try {
      if (await mutate({ ...version(), kind: 'delete' })) setConfirmingDelete(false);
    } finally { setBusy(false); }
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

  return <article className={`daily-development${confirmingDelete ? ' confirming-delete' : ''}`}>
    <div className="daily-development-title">{item.title}</div>
    {!!item.images?.length && <DailyItemImages images={item.images} />}
    <div className="daily-development-meta">
      <time dateTime={item.createdAt}>{day} {timeText}</time>
      {confirmingDelete ? <div ref={deleteArea} className="daily-delete-confirm" role="group" aria-label={`确认删除 ${item.title}`}>
        <button type="button" className="daily-delete-cancel" disabled={busy} autoFocus onClick={() => cancelDelete(true)}>取消</button>
        <button type="button" className="daily-delete-submit" disabled={busy} onClick={() => void confirmDelete()}>{busy ? '删除中…' : '确认删除'}</button>
      </div> : <div className="daily-development-actions">
        {onConvert && <Tooltip content="转成任务"><button type="button" className="daily-development-convert" disabled={busy} onClick={() => onConvert(item)}>转任务</button></Tooltip>}
        <Tooltip content="完成事项"><button type="button" className="daily-development-icon" aria-label={`完成 ${item.title}`} disabled={busy} onClick={() => void complete()}>
          <Check size={13} strokeWidth={2} aria-hidden="true" />
        </button></Tooltip>
        {memo.button}
        {onOpenSession && <Tooltip content={sessionLabel}><button type="button" className={`daily-development-icon${item.sessionId ? ' linked' : ''}`} aria-label={`${sessionLabel} ${item.title}`}
          disabled={openingSession || busy} onClick={() => onOpenSession(item)}>
          <MessageCircle size={13} strokeWidth={1.75} aria-hidden="true" />
        </button></Tooltip>}
        <Tooltip content="删除事项"><button ref={deleteButton} type="button" className="daily-development-icon daily-row-delete" aria-label={`删除事项 ${item.title}`}
          disabled={busy} onClick={() => setConfirmingDelete(true)}>
          <Trash2 size={13} strokeWidth={1.75} aria-hidden="true" />
        </button></Tooltip>
      </div>}
    </div>
    {memo.editor}
  </article>;
}

export function DailyDevelopment({ loaded, items, projects, today, zone, active, mutate, onOpenSession, onOpenTask, openingSession, onChange }: {
  loaded: boolean; items: DailyItem[]; projects: readonly DailyProject[]; today: string; zone: string; active: boolean;
  mutate: DailyMutate; onChange: () => void;
  onOpenSession?: (item: DailyItem) => void; onOpenTask?: (id: string) => void; openingSession: boolean;
}) {
  const [selected, setSelected] = useState<DailyItem | null>(null);
  const groups = groupDaily([...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), item =>
    projects.some(project => project.projectId === item.projectId) ? item.projectId : null);
  const order = [...projects.map(project => project.projectId), null];
  const formatTime = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit' });

  return <aside className="daily-developments" aria-label="开发事项">
    <header><h2>开发事项</h2>{loaded && <span className="daily-development-count">{items.length}</span>}</header>
    <div className="daily-development-list">
      {loaded && !items.length && <p className="daily-empty">暂无开发事项，输入 <code>dev:</code> 即可记录</p>}
      {order.map(projectId => {
        const rows = groups.get(projectId);
        if (!rows?.length) return null;
        const name = projects.find(project => project.projectId === projectId)?.name ?? '未归属';
        return <section key={projectId ?? 'unassigned'} aria-label={name}>
          <h3 className="daily-group">{name} <small>{rows.length}</small></h3>
          {rows.map(item => {
            const at = new Date(item.createdAt);
            const day = dayLabel(dailyDate(at, zone), today, false).split(' · ')[0]!;
            return <DevelopmentCard key={item.id} item={item} day={day} timeText={formatTime.format(at)}
              {...(projectId ? { projectName: name } : {})}
              openingSession={openingSession} mutate={mutate} onChange={onChange}
              {...(onOpenSession ? { onOpenSession } : {})}
              {...(onOpenTask ? { onConvert: setSelected } : {})} />;
          })}
        </section>;
      })}
    </div>
    {active && selected && onOpenTask && <ConvertPanel key={selected.id} item={selected} projects={projects} onClose={() => setSelected(null)} onOpenTask={onOpenTask}
      onConverted={() => { setSelected(null); onChange(); }} />}
  </aside>;
}
